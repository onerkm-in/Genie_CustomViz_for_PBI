# Genie for Power BI — Report Author Guide

> Last updated: 2026-04-20

## What's New (April 2026)

- **AI Insights tab** — auto-generates descriptive analytics on visual load using bound fields (default landing tab)
- **Custom AI Insights prompt** — optional format-pane setting to override auto-generated analytics
- **Two-tab layout** — ✨ AI Insights (default) | 💬 Chat. Agent tab removed
- **Gear icon** — always visible next to Connected badge; opens dev tools modal with Diagnostics + Session Log
- **Scrollable chat** — suggestions and filters now scroll with messages; only the compose bar stays fixed
- **Compact compose bar** — hint text moved to tooltip; reduced padding
- **Merged status indicator** — status text merged into message card spinner for cleaner UX
- **Query result rendering** — Genie answers include tables, charts, and SQL alongside narrative text
- **View toggles on all tabs** — switch between Narrative, Table, Chart, SQL, and Trace on any response
- **Chart types** — bar, line, area, donut, and clustered bar with automatic type detection
- **Animated loading** — spinner with live processing steps (Asking AI → Executing query → Done)
- **Markdown narrative** — bold text, bullet lists, and trend indicators (▲/▼) rendered properly
- **Context-aware copy** — copies SQL on SQL tab, CSV on table tab, narrative text otherwise
- **Custom chart tooltip** — compact HTML tooltip replacing native browser tooltip
- **X-axis label rotation** — -35° rotation for readability on dense charts
- **Proxy query enrichment** — proxy automatically fetches and inlines query result data

---

## Best Practices: Context & Prompt Engineering

### Why it matters
Efficient context and prompt construction directly impact Genie’s performance, cost, and answer quality. Large, noisy, or redundant context slows down AI Insights and increases latency/cost. Well-structured, concise prompts yield faster, more accurate, and more actionable results.

### Author Checklist
- [ ] **Bind only essential fields**: Add only the dimensions and measures needed for the intended analysis. Avoid over-binding (e.g., all columns) — this bloats context and can confuse the model.
- [ ] **Use clear, business-friendly names**: Rename fields in the semantic model for clarity. Genie uses these names in its answers and prompts.
- [ ] **Leverage User Role**: Bind the User Role measure to tailor context and answers per audience (executive, manager, analyst, frontline, etc.).
- [ ] **Review context preview**: Use the Diagnostics panel (gear icon) to see exactly what context is sent. Remove unnecessary fields or filters.
- [ ] **Test with real filters**: Apply realistic slicers/filters and check that the context remains concise and relevant.
- [ ] **Redact sensitive data**: Genie auto-redacts emails/phones, but avoid binding PII fields unless required for analysis.
- [ ] **Keep custom prompts focused**: If overriding the AI Insights prompt, be specific about the analysis needed. Avoid vague or open-ended instructions.
- [ ] **Iterate and validate**: Use the Session Log to review prompt/response pairs. Refine bindings and prompts based on answer quality and latency.

### Prompt Engineering Guidelines
- **Structure matters**: Prompts are built in sections (e.g., context, filters, user role, question). Each section should be clear and minimal.
- **Mandatory scope**: Filters and slicers are always included as a dedicated section. Avoid duplicating this info elsewhere in the prompt.
- **Section ordering**: Use the default order (context → filters → user role → question) for best results.
- **Truncation logic**: Genie will automatically truncate context if it exceeds model limits, prioritizing mandatory scope and user question. Authors should still aim to keep context lean.
- **Progressive rendering**: For large/slow queries, Genie streams partial results. Authors should design prompts to allow for partial, progressive answers when possible.

---

## Quick Start

1. Add the **Genie for Power BI** visual to your report canvas
2. Configure the Databricks connection in the format pane (Workspace URL, proxy or token)
3. Optionally bind **Dimensions**, **Measures**, and **User Role** to enrich the assistant's context

---

## Data Field Bindings

The visual has three field wells you can drag columns/measures into:

| Field Well | Required? | Purpose |
|---|---|---|
| **Dimension (for context)** | Optional | Business dimensions (Region, Product, Segment). Lets the assistant explain answers in the context of selected or filtered data |
| **Measure (for context)** | Optional | KPIs and metrics (Sales, Profit, Margin). Lets the assistant reference actual numbers when answering |
| **User Role (dynamic)** | Optional | A DAX measure that returns the viewer's persona. Drives the visual's UX per user |

---

## Dynamic User Roles

### What it does

The **User Role** field controls the visual's behaviour for each viewer:

- **Welcome subtitle** adapts to the role
- **Analyst** mode auto-enables SQL and trace panels
- The role label is sent to Genie with every question, so the AI adapts its language, depth, and recommendations to the audience

### Built-in roles with tailored subtitles

| Role value | Experience |
|---|---|
| `executive` | Board-ready summaries, top risks, top opportunities |
| `manager` | Guided-first business exploration (default) |
| `analyst` | SQL, table, and trace views enabled automatically |
| `frontline` | Action-oriented investigations with practical next steps |

### Custom roles

You can use **any value** — e.g. `cfo`, `ops`, `sales-rep`, `warehouse-lead`. The visual passes it to Genie as-is, and the AI adapts its response style. Custom roles get a generic subtitle.

---

## How to Set Up Dynamic User Roles

### Step 1 — Create a Roles table

In your semantic model, create a table that maps users to roles:

| Email | Role |
|---|---|
| `alice@contoso.com` | executive |
| `bob@contoso.com` | analyst |
| `carol@contoso.com` | frontline |

> **Tip:** Enable Row-Level Security (RLS) on this table so each user can only see their own row.

### Step 2 — Create a DAX measure

```dax
UserRole =
VAR CurrentUser = USERPRINCIPALNAME()
VAR MatchedRole =
    LOOKUPVALUE(
        Roles[Role],
        Roles[Email], CurrentUser
    )
RETURN
    IF(ISBLANK(MatchedRole), "manager", MatchedRole)
```

This returns `"manager"` as a safe default if the user isn't in the Roles table.

### Step 3 — Bind the measure

Drag the `UserRole` measure into the visual's **User Role (dynamic)** field well.

That's it — each viewer now gets a personalised experience automatically.

---

## Embedded Reports (Service Principal + External IdP)

When a Power BI report is **embedded** in a custom web app (Power BI Embedded / App-Owns-Data), users typically sign in through an external identity provider (Okta, Azure Entra ID, Ping, etc.) rather than Power BI directly. The app then uses a **Service Principal** to generate an embed token on behalf of the viewer.

### How it works

```
User signs in → Okta / Entra ID / external IdP
  → Your app resolves the user's identity and role
    → App calls Power BI REST API with Service Principal
      → Embed token includes EffectiveIdentity (username + RLS role)
        → Power BI enforces RLS → DAX functions see the injected identity
```

In this flow:

- `USERPRINCIPALNAME()` returns whatever your app passes as `username` in the embed token's effective identity
- `CUSTOMDATA()` returns any extra string your app passes in the `customData` field
- RLS roles filter the data so the viewer only sees their permitted rows

### Option A — Use CUSTOMDATA (simplest for embedded)

Your app already knows the user's role from the IdP claims (e.g. Okta group, Entra ID app role). Pass it as `customData` in the embed token:

```json
{
  "datasets": ["<dataset-id>"],
  "identities": [{
    "username": "alice@contoso.com",
    "roles": ["Viewers"],
    "datasets": ["<dataset-id>"],
    "customData": "executive"
  }]
}
```

Then use a simpler DAX measure:

```dax
UserRole = CUSTOMDATA()
```

This avoids needing a Roles lookup table entirely — the app injects the role at embed time.

### Option B — Use the Roles table with injected username

If you prefer to keep role mapping inside the semantic model, use the same `LOOKUPVALUE` approach from the standard setup. The embed token passes the user's email as `username`, and `USERPRINCIPALNAME()` returns it:

```json
{
  "identities": [{
    "username": "alice@contoso.com",
    "roles": ["Viewers"],
    "datasets": ["<dataset-id>"]
  }]
}
```

The DAX measure from Step 2 works unchanged — `USERPRINCIPALNAME()` resolves to `"alice@contoso.com"`, which looks up the role from the Roles table.

### Option C — Map IdP groups to RLS roles

If your IdP (Okta, Entra ID) already assigns users to groups like `Executives`, `Analysts`, `Frontline`:

1. Create matching RLS roles in the semantic model
2. Your app maps the IdP group to the RLS role name when generating the embed token
3. Pass the role name via `customData`

```dax
UserRole =
IF(
    NOT ISBLANK(CUSTOMDATA()),
    CUSTOMDATA(),
    "manager"
)
```

### Which approach to use

| Scenario | Recommended approach | DAX function | Needs Roles table? |
|---|---|---|---|
| **Standard PBI Service / Desktop** | Roles table + USERPRINCIPALNAME | `USERPRINCIPALNAME()` | Yes |
| **Embedded — app knows the role** | CUSTOMDATA | `CUSTOMDATA()` | No |
| **Embedded — roles in semantic model** | Roles table + injected username | `USERPRINCIPALNAME()` | Yes |
| **Embedded — IdP group mapping** | CUSTOMDATA from IdP claim | `CUSTOMDATA()` | No |

### Universal measure (works in both standard and embedded)

If your report needs to work in **both** standard and embedded modes, combine both functions:

```dax
UserRole =
VAR FromCustomData = CUSTOMDATA()
VAR FromLookup =
    LOOKUPVALUE(
        Roles[Role],
        Roles[Email], USERPRINCIPALNAME()
    )
RETURN
    IF(
        NOT ISBLANK(FromCustomData),
        FromCustomData,
        IF(NOT ISBLANK(FromLookup), FromLookup, "manager")
    )
```

This checks `CUSTOMDATA()` first (embedded), then falls back to the Roles table lookup (standard), then defaults to `"manager"`.

> **Key point:** The visual doesn't need to know *how* the role was resolved. It just reads the value from the bound measure. All the identity plumbing happens outside the visual — in the embed token, IdP, and RLS layer.

---

## Fallback Behaviour

If **no measure is bound** to the User Role field well, the visual defaults to `manager`.

Priority order:

```
1. User Role measure (data-driven, per viewer)  →  used if bound
2. Hard default                                  →  "manager"
```

---

## Privacy Controls

| Setting | Effect |
|---|---|
| **Send Report Context To Genie** = ON | Dimensions, measures, filters, and domain guidance are sent with each question |
| **Send Report Context To Genie** = OFF | Only the typed question and optional domain guidance are sent. PBI data stays local |

The visual **always** redacts detected email addresses and phone numbers from context before sending, regardless of this toggle.

---

## Security Posture (Scope-only → UC-enforced)

The visual header carries a small **security badge** that tells every viewer
what trust boundary is in effect. The badge reads live from the **Security
Posture** group in the format pane and changes as you flip toggles.

| Badge | Author declaration | What Genie actually sees |
|---|---|---|
| 🛡 **Scope-only** | `Auth Mode = Shared PAT`, both UC toggles OFF (default) | One service identity for all users. PBI RLS/OLS/`USERPRINCIPALNAME()` roles do **not** reach Genie. PBI page filters, slicers, and cross-filters still flow as an `## ACTIVE FILTERS (MANDATORY SCOPE)` prompt block. |
| 🔒 **UC-enforced (service)** | `Auth Mode = Shared PAT`, `UC Row Filters Enforced` and/or `UC Column Masks Enforced` ON | Same service identity, but the UC row filter / column mask *that is keyed on `current_user()` returns the service principal's permissions for every viewer* — so every user sees the same governed slice. |
| 🔐 **UC-enforced (per-user)** | `Auth Mode = OAuth on-behalf-of` + at least one UC toggle ON | Each request carries the end user's Entra identity; UC row filters + column masks discriminate per user. Requires a proxy build that performs OAuth token exchange (proxy v2). |

> **The toggles describe reality; they do not create it.** Turning the UC
> toggles on without actually deploying Unity Catalog row filters / column
> masks will make the badge lie. Run `scripts/smoke-rls-ols.ps1` after any
> posture change to verify.

### How to enable UC-enforced (service)

Use this tier when a team wants a single governed data slice for everyone
reading the report.

1. In Databricks, on each table Genie reads, attach a row filter and/or
   column mask. A static example:
   ```sql
   -- Row filter: restrict the service principal to one region
   CREATE OR REPLACE FUNCTION genie_region_filter(region STRING)
   RETURNS BOOLEAN
   RETURN region = 'East';

   ALTER TABLE main.superstore.fct_orders
     SET ROW FILTER genie_region_filter ON (region);

   -- Column mask: hide profit unless the caller is in an allowlist
   CREATE OR REPLACE FUNCTION mask_profit(v DOUBLE)
   RETURNS DOUBLE
   RETURN CASE
     WHEN is_member('genie_margin_admins') THEN v
     ELSE NULL
   END;

   ALTER TABLE main.superstore.fct_orders
     ALTER COLUMN profit SET MASK mask_profit;
   ```
2. Grant the **shared PAT's service principal** membership in whatever UC
   groups the policies expect.
3. In Power BI → format visual → **Genie Settings → Security Posture**:
   - Turn on **UC Row Filters Enforced**.
   - Turn on **UC Column Masks Enforced** (if applicable).
   - Leave **Auth Mode** on `Shared PAT (default)`.
4. Save and flip **Apply / Refresh AI Insights** once so the new posture
   flows into the next Genie prompt.
5. Run `scripts/smoke-rls-ols.ps1` — the script is not fooled by toggles;
   it actually probes Genie and reports whether UC is really enforcing.

### How to enable UC-enforced (per-user)

Use this tier when a team needs every viewer to see only their own slice
(the real RLS/OLS replacement). This requires a different auth path.

1. **Upgrade the proxy** to a build that supports OAuth on-behalf-of token
   exchange against Entra. The current `proxy/server.js` uses a shared PAT
   and does **not** do OBO; tracked as proxy v2 in the roadmap.
2. Make UC policies keyed on the user, not a static value:
   ```sql
   CREATE OR REPLACE FUNCTION genie_region_filter(region STRING)
   RETURNS BOOLEAN
   RETURN EXISTS (
     SELECT 1 FROM main.superstore.dim_user
     WHERE user_principal_name = current_user()
       AND (region_allowed = 'ALL' OR region_allowed = region)
   );
   ```
3. In Power BI → **Genie Settings → Security Posture**:
   - Turn on **UC Row Filters Enforced** (and masks, if used).
   - Set **Auth Mode** to **OAuth on-behalf-of**.
4. Validate end-to-end with two different PBI accounts; confirm
   `scripts/smoke-rls-ols.ps1` (run under the restricted account) reports
   `ENFORCED` on both probes.

### What PBI RLS / OLS continues to do

Nothing changes for report visuals *other than this one*. Native tables,
matrices, and charts still obey the semantic model's RLS/OLS roles because
they use Power BI's DAX engine. The Genie visual is simply a different
data path — an external AI/BI service reached over HTTP — and therefore
needs its own enforcement layer, which is UC.

---

## AI Insights Tab

The **AI Insights** tab is the default landing tab. It automatically generates descriptive analytics when the visual loads:

### How it works

1. On load, the visual builds a prompt from bound dimensions and measures
2. It sends the prompt to Genie via `startConversation`
3. A stepped loading spinner shows progress (Building analysis prompt → Connecting to Genie → live status)
4. The result is cached — switching tabs or resizing won't re-fire the query

### Customizing the prompt

Set **AI Insights Prompt** in the format pane to override the auto-generated prompt. Leave it blank to use the default template, which analyses:

- KEY KPIs with trend direction
- Distribution across dimensions
- Standout findings
- Top and bottom performers
- Correlations between metrics

### Actions

- **Regenerate** — re-fires the insights query (e.g. after changing filters)
- **Ask a follow-up** — switches to the Chat tab for deeper exploration

---

## Connection Modes

The visual can reach Databricks Genie in two different ways. The **Connection Mode** dropdown at the top of *Genie Settings* controls which path the visual uses.

### Side-by-side comparison

| Aspect | Proxy mode | Direct mode |
|---|---|---|
| **How it works** | Visual → your `localhost` (or company) proxy → Databricks Genie | Visual → Databricks Genie directly from the browser |
| **Token location** | Stays on the proxy (`config.json`), never enters the report file | Pasted into the report as **Access Token**; saved inside the `.pbip`/`.pbix` |
| **Who can use the report** | Anyone with access to the proxy endpoint | Anyone who opens the report file (the embedded token authenticates as you) |
| **Revocation** | Rotate the proxy's PAT / rotate the managed identity | Revoke the PAT in Databricks — affects every report that embeds it |
| **Multi-workspace / multi-space routing** | Yes — named profiles in `config.json` | No — one Space ID per report |
| **Audit attribution** | All calls attributed to the proxy's identity | All calls attributed to the token owner |
| **CORS requirement** | None (proxy sits on localhost) | Databricks must allow `https://app.powerbi.com` (and Desktop sandbox) in its CORS config |
| **Setup effort** | ~2 min (install once) + one-time `config.json` edit | ~30 s: paste three values into the visual |
| **Best suited for** | Teams, shared reports, production | Solo exploration, trial/demo, quick validation |

### The three Connection Mode values

- **Auto (recommended)** — The visual picks for you: if **API Base URL** is filled in, it uses proxy mode, otherwise direct. This is the default and preserves backward compatibility with older setups.
- **Proxy** — Force proxy mode. The visual only calls the URL in **API Base URL**; it will surface a clear error if that field is blank.
- **Direct** — Force direct mode. The visual ignores **API Base URL** entirely and calls Databricks directly using **Access Token** + **Genie Space ID**.

> **Why force a mode instead of leaving Auto?** Two cases:
> - You've filled in both the proxy URL and a PAT (e.g. testing), and you want to toggle which is active without clearing fields.
> - You're diagnosing a connection problem and need to confirm that a specific path really is being taken.

### Choosing a mode — decision flow

1. **Is the report for just you, on your own machine, for learning or a demo?** → Direct mode is fine. Paste Workspace URL, PAT, Space ID.
2. **Will other people open the report?** → Proxy mode. The PAT must not ship in the file.
3. **Do you need different Genie spaces per report page, or per user role?** → Proxy mode with named profiles (see below).
4. **Is your Databricks tenant behind a corporate network that blocks outbound browser traffic from Power BI?** → Proxy mode. The proxy can run on an allowed host.
5. **Does Databricks block CORS for `app.powerbi.com` in your tenant?** → Direct mode will fail with *"Power BI blocked the browser request"*. Switch to Proxy mode.

### Field reference by mode

| Field | Proxy mode | Direct mode | Notes |
|---|---|---|---|
| Connection Mode | *Auto* or *Proxy* | *Auto* or *Direct* | Explicit modes give clearer error messages in the banner |
| Databricks Workspace URL | **Required** | **Required** | Used for routing (proxy) or as the direct endpoint |
| API Base URL | **Required** | Leave blank | e.g. `http://127.0.0.1:8787` (use IP, not `localhost` — avoids 2s IPv6 penalty on Windows) |
| Assistant Profile | Optional | Ignored | Only needed when the proxy has multiple named profiles |
| Access Token (PAT) | Ignored (proxy owns auth) | **Required** | Direct mode only. **Stored in the .pbix — treat the file as sensitive** |
| Genie Space ID | Optional (profile provides one) | **Required** | Direct mode's only routing target |
| SQL Warehouse ID | Ignored | Optional | Direct-mode only. When set, the visual auto-starts a stopped warehouse before asking Genie |
| Proxy Shared Key | Optional | Ignored | Sent as `X-Genie-Key` header. Required when the deployed proxy sets `sharedKey` in `config.json` |

### Security notes

- **Direct mode stores the PAT inside the `.pbix`.** Anyone with read access to the report inherits the token's permissions. The visual surfaces a red *Security notice* when this condition is detected. For shared or published reports, always prefer Proxy mode — the proxy holds the token on the server side.
- **Proxy Shared Key** locks down a publicly deployed proxy: set `"sharedKey": "…"` in `proxy/config.json` and paste the same value into the *Proxy Shared Key* field in the visual. Missing or wrong values receive `401`. Leave `sharedKey` unset for local-only proxies.
- **URL validation** rejects non-`http(s)` schemes so `javascript:`, `data:`, and `file:` URLs can never be typed into the Workspace URL or API Base URL fields.

### Proxy authentication (proxy mode only)

The proxy supports two identity sources:

| Method | When to use | Setup |
|---|---|---|
| **PAT (Personal Access Token)** | Quick start, dev/test | Set `token` in the `config.json` profile |
| **Azure Managed Identity / Service Principal** | Production, automatic token rotation | Leave `token` blank or remove it. Install `@azure/identity` in the proxy (`npm install @azure/identity`). The proxy automatically uses `DefaultAzureCredential` |

When no PAT is configured, the proxy falls back to Azure Identity automatically — no code changes needed. This supports:
- **Managed Identity** (when proxy runs on Azure App Service, AKS, Azure VM)
- **Service Principal** (via `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_CLIENT_SECRET` environment variables)
- **Azure CLI** (`az login` — for local development)

### Troubleshooting connection errors

| Error | Most likely cause | Fix |
|---|---|---|
| *"Power BI Desktop blocked the browser request…"* in **direct mode** | Tenant does not CORS-allow `app.powerbi.com` | Switch to Proxy mode |
| Same error in **proxy mode** | Proxy is not running, or visual's WebAccess allow-list doesn't cover the proxy's port | Check `npm start` in `proxy/` shows *"Proxy listening on 8787"*; confirm `capabilities.json` lists your proxy URL |
| *"Direct mode ignores the API Base URL"* in the banner | Connection Mode is set to *Direct* but API Base URL is populated | Either clear API Base URL, or change mode to *Auto*/*Proxy* |
| *"Proxy mode requires an API Base URL"* | Connection Mode is set to *Proxy* but the URL field is blank | Either enter the URL, or change mode to *Auto*/*Direct* |
| 401 / 403 from Databricks | PAT expired or lacks Genie permission | Re-issue PAT under *User Settings → Developer → Access Tokens*; make sure the user has access to the Genie space |

---

## Developer / Troubleshooting

The **gear icon** next to the Connected badge is always visible and opens a dev tools modal with:

- **Diagnostics** — context preview showing what data the visual sees
- **Session Log** — timestamped log of API calls, errors, and events (with copy button)

This is available to all users (not gated by Developer Mode) so business users can share diagnostic info when reporting issues.

Additionally, enable **Developer Mode** in the format pane for:

- Generated SQL inspection (**Show SQL**)
- Routing/orchestration traces (**Show Trace**)
- Configuration issue warnings

---

## Future Release Items

The following capabilities are planned for future releases:

### Telemetry and Analytics

Anonymous usage tracking to measure adoption and inform product decisions:

- **Questions asked** — count per session, per role, per Genie space
- **Response times** — P50/P95 latency from question to answer
- **Role distribution** — which user modes are most active
- **Feedback sentiment** — thumbs up/down ratios over time
- **Error rates** — failed Genie calls, timeouts, configuration issues
- **Session depth** — average questions per conversation

Telemetry will be opt-in and privacy-respecting (no PII, no question content). Implementation options include Azure Application Insights, a lightweight proxy-side counter log, or a Databricks-native telemetry table.

### Multi-Space Routing (Single Workspace)

Today the visual connects to **one Genie space per conversation**. When a single Databricks workspace contains multiple Genie spaces (e.g. IT, Sales, Ops, HR, Accounts), the proxy can already route to any of them via named profiles in `config.json`. Future enhancements will make this smarter:

**Role-based routing** — The proxy will use the viewer's `userMode` (from the bound User Role measure) to automatically select the right Genie space:

- A `roleRouting` map in `config.json` will map roles to profiles, e.g. `"sales-analyst" → "sales"`, `"executive" → "enterprise"`
- Executives automatically route to a unified enterprise space (backed by a UNION ALL view across departments)
- Specialists automatically route to their domain-specific space (with tailored Genie instructions)
- Report authors only need to bind the User Role measure — no profile selection in the format pane

**Implementation approach:**

| Layer | What |
|---|---|
| **Data** | A unified Unity Catalog view (`enterprise.vw_all_metrics`) that unions department views, plus per-department views for specialist spaces |
| **Genie** | An enterprise space for cross-department questions, plus per-department spaces with domain-specific instructions |
| **Proxy** | A `roleRouting` config that maps `userMode` values to profile names (~10 lines of code) |
| **Visual** | No changes — the existing `userMode` payload is already sent with every request |

**Key insight:** Within a single workspace, all data lives in the same Unity Catalog. Cross-department federation is best solved at the **data layer** (unified views) rather than the agent layer (fan-out queries). Genie generates SQL against whichever view it's pointed at — the routing just picks the right space for the audience.

### Supervisor Agent Pattern (Multi-Workspace)

For scenarios involving multiple Databricks workspaces or true cross-space intelligence, the Mosaic AI Agent Framework's **supervisor/helper agent** pattern is the target architecture:

- A **supervisor agent** (deployed as a Model Serving endpoint) receives the user's question and decides which specialist Genie spaces to query
- Each Genie space is registered as a **tool** the supervisor can invoke
- The supervisor LLM handles routing ("Which departments does this question involve?"), schema alignment, aggregation logic, and answer synthesis
- The proxy routes to the supervisor endpoint instead of a Genie space — the visual and format pane remain unchanged
- Unity Catalog governance applies to every tool call

This is distinct from simple fan-out because the supervisor **reasons about the question** — it queries only the relevant spaces, understands that margins shouldn't be summed, and produces a coherent narrative from multiple results.

### Localization (i18n)

All user-facing strings are currently hardcoded in English. Future localization will:

- Extract all UI strings (header, subtitles, button labels, error messages, status text) into resource files
- Leverage the Power BI Localization Manager (already instantiated but unused)
- Support locale-aware number and date formatting
- Allow role subtitle customization per language
- Target languages: English, Spanish, French, German, Portuguese, Japanese, Chinese (Simplified)
