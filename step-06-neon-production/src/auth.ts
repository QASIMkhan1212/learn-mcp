import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { fetchClientMetadataResource } from "./client-metadata-fetch";

/**
 * Builds the Better Auth instance for one request. Workers hand us bindings
 * (env.DB) per request, so the instance is created here instead of at module
 * level. It is cheap: it only wires config together.
 *
 * `baseUrl` is the public origin of this Worker, such as
 * https://learn-mcp-step-06.you.workers.dev. Tokens are bound to `${baseUrl}/mcp`.
 */
export function createAuth(env: Env, baseUrl: string) {
  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: new D1Dialect({ database: env.DB }),
  });

  /** Every company the user belongs to, oldest first. */
  const companiesOf = async (userId: string) =>
    (await db
      .selectFrom("member")
      .select(["organizationId"])
      .where("userId", "=", userId)
      .orderBy("createdAt", "asc")
      .execute()) as { organizationId: string }[];

  const activeOf = (session: unknown) => (session as { activeOrganizationId?: string | null }).activeOrganizationId;

  // `auth` is used inside the hooks below, so declare it first.
  // eslint-disable-next-line prefer-const
  let auth: ReturnType<typeof build>;

  function build() {
    return betterAuth({
      baseURL: baseUrl,
      secret: env.BETTER_AUTH_SECRET,
      // Better Auth has no built-in D1 support, so it talks to D1 through Kysely.
      database: { db, type: "sqlite" },
      emailAndPassword: { enabled: true, minPasswordLength: 8 },

      databaseHooks: {
        user: {
          create: {
            // First sign-in: give the new user a personal company they administer.
            after: async (user) => {
              const slug = `personal-${user.id.slice(0, 12).toLowerCase().replace(/[^a-z0-9]/g, "")}`;
              await auth.api.createOrganization({
                body: { name: `${user.name || user.email}'s company`, slug, userId: user.id },
              });
            },
          },
        },
        session: {
          create: {
            // Start each sign-in in the user's first company. When someone belongs
            // to several, the connect flow asks which one to use (see postLogin).
            before: async (session) => {
              const [first] = await companiesOf(session.userId);
              return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
            },
          },
        },
      },

      plugins: [
        // Companies, members and roles. The person who creates a company is its admin.
        organization({ creatorRole: "admin" }),
        // Signs access tokens as JWTs so /mcp can check them with the public key.
        jwt({ disableSettingJwtHeader: true }),
        // OAuth 2.1 authorization server for MCP, plus the discovery metadata.
        mcp({
          loginPage: "/sign-in",
          consentPage: "/consent",
          resource: `${baseUrl}/mcp`,

          // Dynamic Client Registration is only the fallback the spec still allows.
          // The preferred way is a Client ID Metadata Document (cimd below).
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,

          postLogin: {
            page: "/select-company",
            // Ask which company to use whenever the user belongs to more than one.
            // On the way back from the page, make sure the session really holds
            // a company the user is a member of: the client could send us here
            // without having chosen one.
            shouldRedirect: async ({ user, session, isContinuation }) => {
              const companies = await companiesOf(user.id);
              if (isContinuation) return !companies.some((c) => c.organizationId === activeOf(session));
              return companies.length > 1;
            },
            // The chosen company is stored with the consent, then copied into the
            // access token below, so it comes from the verified token and never
            // from a tool argument.
            consentReferenceId: async ({ user, session }) => {
              const companies = await companiesOf(user.id);
              // One company: no choice to make. Several: the one picked on /select-company.
              const chosen = companies.length === 1 ? companies[0]?.organizationId : activeOf(session);
              if (!chosen || !companies.some((c) => c.organizationId === chosen)) {
                throw new Error("No company selected");
              }
              return chosen;
            },
          },

          // Put the company in the token. The role is NOT put here: it can change,
          // so /mcp looks it up in the database on every request.
          customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
        }),
        cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
      ],
    });
  }

  auth = build();
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
