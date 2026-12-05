// Skills over MCP (the io.modelcontextprotocol/skills extension). Two skills:
//   monthly-sales-review  shared: the same text for every company, packed from the skills/ folder
//   company-playbook      per company: built on each request from that company's own row
// The client calls skills/list, skills/get and resources/read. All of them run for the verified
// caller, so a company's playbook is only ever built for, and served to, that company.
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { Sql } from "./db";
import type { Identity } from "./identity";
import { getPlaybook, renderCompanyPlaybook } from "./playbook";
import { SHARED_SKILLS } from "./skills/generated";

export const PLAYBOOK_SKILL = "company-playbook";
const BASE = "skill://";
const uriOf = (skill: string, file: string) => `${BASE}${skill}/${file}`;

interface Deps {
  /** Runs a read-only, company-scoped transaction (the same helper the tools use). */
  read: <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;
  identity: Identity;
}

// The shared skills never change while the Worker runs, so their entries (digests included) are built once.
let sharedEntries: Promise<Map<string, Skill>> | undefined;
function shared(): Promise<Map<string, Skill>> {
  sharedEntries ??= (async () => {
    const entries = new Map<string, Skill>();
    for (const [name, files] of Object.entries(SHARED_SKILLS)) entries.set(uriOf(name, "SKILL.md"), await skillEntry(name, files, { baseUri: BASE }));
    return entries;
  })();
  return sharedEntries;
}

export function createSkillsExtension({ read, identity }: Deps): SkillsExtension {
  const playbookFiles = async () => {
    const playbook = await read((sql) => getPlaybook(sql));
    return { "SKILL.md": renderCompanyPlaybook(playbook) };
  };
  const playbookEntry = async () => skillEntry(PLAYBOOK_SKILL, await playbookFiles(), { baseUri: BASE });

  const source: SkillSource = {
    async list() {
      const skills = [...(await shared()).values()];
      try {
        skills.push(await playbookEntry());
      } catch (error) {
        // A partial listing is allowed. Log the kind of failure only: never text a person typed.
        console.error(JSON.stringify({ event: "skills_list_playbook_failed", requestId: identity.requestId, orgId: identity.orgId, kind: error instanceof Error ? error.name : "error" }));
      }
      return { skills: skills.sort((a, b) => a.uri.localeCompare(b.uri)) };
    },

    async get(uri) {
      const sharedEntry = (await shared()).get(uri);
      if (sharedEntry) return sharedEntry;
      // The playbook is the caller's own. Any other URI, including another company's, is simply unknown.
      return uri === uriOf(PLAYBOOK_SKILL, "SKILL.md") ? playbookEntry() : undefined;
    },

    async read(uri) {
      if (uri === uriOf(PLAYBOOK_SKILL, "SKILL.md")) return { text: (await playbookFiles())["SKILL.md"], mimeType: "text/markdown" };
      const match = /^skill:\/\/([^/]+)\/(.+)$/.exec(uri);
      const text = match ? SHARED_SKILLS[match[1]!]?.[match[2]!] : undefined;
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },

    // Shown in resources/list too, so clients without the skills methods can still find them.
    async listResources() {
      const entries = [...(await shared()).values()];
      return [...entries.map((s) => ({ uri: s.uri, name: s.frontmatter.name, description: s.frontmatter.description, mimeType: "text/markdown" })),
        { uri: uriOf(PLAYBOOK_SKILL, "SKILL.md"), name: PLAYBOOK_SKILL, description: "This company's own targets, product terms and sign-off steps.", mimeType: "text/markdown" }];
    },
  };

  // Everything depends on who is asking, so everything is private; ttlMs 0 means "ask again", so an
  // admin's change shows up on the next list.
  return new SkillsExtension({ source, baseUri: BASE, cacheHint: { ttlMs: 0, cacheScope: "private" } });
}
