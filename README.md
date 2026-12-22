# csv-prompt

Fill CSV columns from a JSON API or a language model, one request per row.

```
row ─▶ request ─▶ stored response ─▶ columns
```

Each row becomes one HTTP request. Every usable response is stored under a fingerprint of its request (method, URL and body), and the new columns are read from the stored responses. So:

- a rerun sends only what isn't stored yet: new rows, and rows whose request changed
- changing which fields you keep sends nothing
- identical requests are sent once
- a crash or Ctrl-C loses nothing that had already arrived

The input file is never modified; the output is rebuilt from the store on every run.

## Setup

```bash
bun install
```

The examples run from a checkout with `bun run src/index.ts`.

## Calling an API

`http` sends a request for each row and keeps fields of the JSON response as columns.

Given `examples/github.csv`:

```csv
company,org
Stripe,stripe
Vercel,vercel
...
```

and the fields to keep, as [JSON Pointers](https://www.rfc-editor.org/rfc/rfc6901) into the response (`examples/extract.json`):

```json
{
  "name": "/name",
  "description": "/description",
  "repos": "/public_repos",
  "followers": "/followers",
  "blog": "/blog"
}
```

run:

```bash
bun run src/index.ts http examples/github.csv \
  --url "https://api.github.com/orgs/{org}" \
  --extract @examples/extract.json
```

```
6 rows, 6 requests: 0 stored, 6 sent
→ examples/github.out.csv
```

`examples/github.out.csv`:

```csv
company,org,name,description,repos,followers,blog,_error
Stripe,stripe,Stripe,,105,3795,https://stripe.dev,
Vercel,vercel,Vercel,Agentic infrastructure for every app and agent.,246,32443,https://vercel.com,
...
```

Run it again and nothing is sent: `6 rows, 6 requests: 6 stored, 0 sent`.

### URL

`--url` is an [RFC 6570](https://www.rfc-editor.org/rfc/rfc6570) URI template:

| Template          | Inserts                                       | `Acme & Co` becomes                |
| ----------------- | --------------------------------------------- | ---------------------------------- |
| `{company}`       | the value, URL-encoded                        | `Acme%20%26%20Co`                  |
| `{+company}`      | the value, keeping reserved characters (`/`, `&`, …) | `Acme%20&%20Co`             |
| `{?company,page}` | a query string                                | `?company=Acme%20%26%20Co&page=2`  |

Use `{+column}` for a column that holds a path or a whole URL. A column name with characters other than letters, digits, `_` and `.` is written percent-encoded: `{Company%20Name}`.

### Body

`-d` takes a JSON body, or `@file` to read one. A `{column}` inside a string value inserts the row's value as a string, so the body stays valid JSON and nothing needs escaping:

```bash
bun run src/index.ts http companies.csv \
  --url "https://api.example.com/v1/enrich" \
  -H "Authorization: Bearer $EXAMPLE_API_KEY" \
  -d '{"domain": "{website}", "name": "{company}"}' \
  --extract '{"industry": "/industry", "employees": "/headcount"}'
```

`{{` and `}}` are literal braces, as in Python and Rust format strings. GraphQL needs them, with the row's values passed as variables:

```json
{
  "query": "query($login: String!) {{ organization(login: $login) {{ name }} }}",
  "variables": { "login": "{org}" }
}
```

The method is GET, or POST when there's a body; `-X` sets another.

### Headers

`-H "Name: value"` adds a header, sent as given. `Accept: application/json` is sent unless you set it, and `Content-Type: application/json` too when there's a body.

A request is stored under its method, URL and body. Headers are left out because they carry credentials, so:

- put row values in the URL or the body, where they're part of the request
- put credentials in a header rather than the URL, which is stored
- after changing a header that changes responses, such as an API version, rerun with `--refresh`

### Fields

Each `--extract` entry names an output column and a JSON Pointer into the response: `/name`, `/tags/0` for the first item of an array, `""` for the whole response. In a key, write `/` as `~1` and `~` as `~0`.

Values are written as:

- strings as they are
- numbers and booleans as in JSON
- arrays and objects as JSON text
- `null`, or a field the response doesn't have, as an empty cell

A pointer that's missing from some responses is reported, which catches typos:

```
6 rows, 6 requests: 6 stored, 0 sent
  "stars" (/stargazers) wasn't in 6 of 6 responses
```

Changing `--extract` sends nothing: the columns are read again from the stored responses.

## Asking a model

`llm` asks a language model to fill columns for each row, with structured output.

Given `examples/sample.csv`:

```csv
company,website
Stripe,https://stripe.com
Vercel,https://vercel.com
...
```

describe the columns to fill (`examples/schema.json`):

```json
{
  "title": "The exact page title from the company website",
  "tagline": "The main hero or tagline text visible on the homepage",
  "reasoning": "Brief explanation of how you determined the tagline"
}
```

and run it with `--search`, so the model can visit each website:

```bash
bun run src/index.ts llm examples/sample.csv --schema examples/schema.json --search
```

`examples/sample.out.csv`:

```csv
company,website,title,tagline,reasoning,_error
Stripe,https://stripe.com,Stripe | Financial Infrastructure for the Internet,Financial infrastructure for the internet,The hero heading on stripe.com's homepage,
...
```

The summary counts the tokens used, with the cost when the model's price is known.

### Schema

In a `.json` file, each key is an output column. Its value is a description, for a string, or a [JSON Schema](https://json-schema.org) for anything else:

```json
{
  "category": { "description": "What the company sells", "enum": ["Software", "Services", "Other"] },
  "employees": { "description": "Headcount, if published", "type": ["integer", "null"] }
}
```

A `.ts` or `.js` file exports its schema as `default` (or as `schema`). Any [Standard Schema](https://standardschema.dev) library that can produce JSON Schema works, such as zod 4 (`examples/schema.ts`):

```ts
import { z } from "zod";

export default z.object({
  title: z.string().describe("The exact page title from the company website"),
  tagline: z.string().describe("The main hero or tagline text visible on the homepage"),
  reasoning: z.string().describe("Brief explanation of how you determined the tagline"),
});
```

The schema's top-level properties are the columns. Nested objects and arrays are written as JSON text.

Every answer is checked against the schema. An answer that isn't JSON, or doesn't fit, is asked for again like a failed request; a refusal or an answer cut short is not.

xAI and OpenAI enforce the schema while the model writes (strict structured output). That needs every property to be required and no other properties to be allowed, so a field that may have no answer should be nullable instead of optional: `.nullable()` rather than `.optional()` in zod, `"type": ["string", "null"]` in JSON Schema. A schema that doesn't qualify is refused before anything is sent.

### Prompt and inputs

The prompt is the system message. It defaults to `Fill in each field as described in the schema.`; set it with `-p "…"` or `-p @prompt.txt`.

Each row is the user message, as JSON:

```json
{"company":"Stripe","website":"https://stripe.com"}
```

Every column except `_error` is sent; `--columns company,website` chooses. Changing the prompt, the model, the schema, `--search` or the columns sent asks again. Editing a column that isn't sent doesn't.

### Providers

| `--provider`    | API                         | Key              | Default model   | `--search`                           |
| --------------- | --------------------------- | ---------------- | --------------- | ------------------------------------ |
| `xai` (default) | Responses                   | `XAI_API_KEY`    | `grok-4.3`      | yes                                  |
| `openai`        | Responses                   | `OPENAI_API_KEY` | `gpt-5.6-luna`  | yes                                  |
| `groq`          | Chat Completions, JSON mode | `GROQ_API_KEY`   | `groq/compound` | no; compound models search on their own |

- `-m` picks another model, `--api-key` passes the key directly, and `--base-url` points at another endpoint that speaks the same API, such as a gateway or a local server.
- Groq's JSON mode doesn't enforce the schema, so the schema goes in the instructions and every answer is checked when it arrives.
- Requests to OpenAI are sent with `store: false`, so OpenAI doesn't keep them.
- Costs are known for the xAI and OpenAI default models. For other models the summary counts tokens without a cost.
- If a different model answers than the one you asked for, the summary says so.

## Reruns

Responses are kept in `.csv-prompt/store.sqlite` in the current directory; `--store` chooses another file. A row's request is sent only if its response isn't stored:

| You change                                                 | What's sent                                 |
| ---------------------------------------------------------- | ------------------------------------------- |
| nothing                                                    | nothing                                     |
| add rows, or edit values that go into requests             | those rows' requests                        |
| the URL, body, prompt, model, schema or columns sent       | the requests that changed                   |
| `--extract`, the order of rows, columns that aren't sent   | nothing                                     |
| a header, such as an API version                           | nothing; use `--refresh`                    |

Rows that failed are tried again: failures are never stored. Duplicate rows make one request.

- `--refresh` sends every request again and replaces what's stored.
- `--dry-run` shows the first three requests (header names, never their values) and how many would be sent, then stops without sending anything or creating a store:

```
Dry run: 6 rows, 6 requests: 0 stored, 6 to send
  GET https://api.github.com/orgs/stripe
    headers: accept
  ...
```

The store is an SQLite file only you can read. It holds each request's method, URL and body, and the response it got. Request headers, and so your API keys, are never written, and neither is `Set-Cookie`. A `.csv-prompt` folder made for the store contains a `.gitignore`, so it's never committed. Several runs can share a store at once; delete it to start over.

## Failures

A row that fails gets the reason in `_error`, always the last column, and the run carries on with the other rows.

Within a run, up to `--retries` more attempts are made:

| Failure                                                   | Retried                                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------------- |
| 429 Too Many Requests, 503 Service Unavailable            | yes, and all sending pauses for the `Retry-After`                      |
| couldn't connect                                          | yes: the request never left                                            |
| timeout, connection dropped, 408, 500, 502, 504           | if the request is idempotent: GET, HEAD, OPTIONS, PUT, DELETE, and `llm` |
| a model answer that isn't JSON or doesn't fit the schema  | yes                                                                    |
| 401, 407                                                  | no, and the run stops: unsent rows get `Not sent: …`                   |
| any other 4xx, a response that isn't JSON                 | no                                                                     |

A POST that timed out may still have been processed, so it isn't repeated in the same run; the next run sends it again. Retries back off exponentially with jitter, up to 30 seconds apart, and count toward `--rate-limit`. A `Retry-After` longer than five minutes stops the run.

The first Ctrl-C stops sending and waits for the requests in flight, which are stored as they arrive. A second Ctrl-C cancels them, and a third quits at once. The output is written with `Interrupted` in `_error` for the rows that weren't sent; rerun to send them.

## Pipelines

`-` reads the input from stdin. The output then goes to stdout, as it does anywhere with `-o -`; progress and the summary go to stderr. A row that failed in one step keeps its `_error` and isn't sent by the next:

```bash
bun run src/index.ts http examples/github.csv \
    --url "https://api.github.com/orgs/{org}" --extract @examples/extract.json -o - \
  | bun run src/index.ts llm - --schema examples/schema.json --columns company,blog --search \
    -o examples/github.enriched.csv
```

A step can't write a column its input already has. To change a step, run it again on its original input: responses are stored, so only what's new is sent.

## Exit status

| Code | Meaning                                         |
| ---- | ----------------------------------------------- |
| 0    | every row filled                                |
| 1    | some rows failed; see `_error`                  |
| 2    | usage or configuration error; nothing was sent  |
| 130  | interrupted                                     |

## Options

`http`:

| Option                         | Description                                    |
| ------------------------------ | ---------------------------------------------- |
| `--url <template>`             | Request URL template (required)                |
| `--extract <json\|@file>`      | Output columns as JSON Pointers (required)     |
| `-X, --method <method>`        | Default: GET, or POST with a body              |
| `-H, --header <"Name: value">` | Repeatable                                     |
| `-d, --data <json\|@file>`     | JSON body template                             |

`llm`:

| Option                       | Description                                          |
| ---------------------------- | ---------------------------------------------------- |
| `-s, --schema <file>`        | `.json`, `.ts` or `.js` (required)                   |
| `-p, --prompt <text\|@file>` | The instructions                                     |
| `-c, --columns <a,b>`        | Input columns to send (default: all but `_error`)    |
| `--provider <name>`          | `xai`, `openai` or `groq` (default: `xai`)           |
| `-m, --model <id>`           | Default: the provider's                              |
| `--search`                   | Let the model search the web (xai, openai)           |
| `--api-key <key>`            | Default: the provider's environment variable         |
| `--base-url <url>`           | Another endpoint that speaks the provider's API      |

Both:

| Option                   | Default                                | Description                                      |
| ------------------------ | -------------------------------------- | ------------------------------------------------ |
| `-o, --output <path\|->` | `<input>.out.csv`, or stdout for stdin | Where to write the CSV; never the input          |
| `--concurrency <n>`      | 5                                      | Requests in flight at once                       |
| `--rate-limit <n>`       | 20                                     | Requests started per second, retries included    |
| `--retries <n>`          | 5                                      | Further attempts after a failure that may pass   |
| `--timeout <seconds>`    | 30 for `http`, 120 for `llm`           | Per attempt                                      |
| `--store <path>`         | `.csv-prompt/store.sqlite`             | The response store                               |
| `--refresh`              |                                        | Send every request again                         |
| `--dry-run`              |                                        | Show the requests and totals; send nothing       |

## Standards

| Concern          | Standard                                                              |
| ---------------- | --------------------------------------------------------------------- |
| CSV              | RFC 4180, UTF-8 (save from Excel as "CSV UTF-8"); a byte order mark is kept |
| URL templates    | RFC 6570, all levels                                                  |
| Fields           | RFC 6901 JSON Pointer                                                 |
| Request identity | SHA-256 of the RFC 8785 canonical JSON of method, URL and body        |
| Retries          | RFC 9110 method idempotency, status codes and `Retry-After`           |
| Schemas          | JSON Schema 2020-12; Standard Schema for `.ts` and `.js` files        |

## Development

```bash
bun test
```

```bash
bunx tsc --noEmit
```

The tests include the [uritemplate-test](https://github.com/uri-templates/uritemplate-test) conformance suite, the RFC 6901 and RFC 8785 examples, CSV round trips checked against an independent parser (csv-parse), and end-to-end runs against local servers that inject 429s, 5xx errors, timeouts and dropped connections.
