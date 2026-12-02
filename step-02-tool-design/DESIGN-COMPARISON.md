# Bad vs good tool design

`src/bad-design.ts` has one deliberately bad tool. It is never registered on the server. The good versions are in `src/server.ts`.

| Aspect | Bad (`notes`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note`) | Why the good one is called correctly more often |
| --- | --- | --- | --- |
| Name | `notes`: one name for reading, writing and deleting | One verb and one noun per tool | The model picks a tool from its name first. Four clear names leave no choice to guess. |
| Description | None | Says when to use it, when not to, and what to call next | A description is the model's only manual. With none, it guesses from the name. |
| Input | `action` (any string) plus `data` (any object) | Required fields, length limits, an enum for `kind`, an id pattern | A tight schema makes a wrong call fail early, with a message that names the fix. |
| Output | Plain `"ok"` text | Structured content plus a short text summary | The model (and later a UI) can read the id without parsing prose. |
| Annotations | None | `readOnlyHint`, `destructiveHint` set per tool | The host can ask the user before a delete and run reads freely. |
| Errors | `throw new Error("bad")`, and `"ok"` even when nothing was deleted | `isError` result saying what went wrong and what to call next | The model can recover on its own instead of telling the user it failed. |
| Safety | One tool can delete anything with a wrong `action` | Delete is its own tool, marked destructive, with "confirm first" in its description | A destructive step is visible to the host and the user. |

In short: the model only knows what the server tells it. The good design tells it everything it needs in the name, the description, the schema and the errors.
