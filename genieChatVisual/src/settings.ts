import { formattingSettings } from "powerbi-visuals-utils-formattingmodel";

import FormattingSettingsModel = formattingSettings.Model;
import FormattingSettingsCompositeCard = formattingSettings.CompositeCard;
import FormattingSettingsGroup = formattingSettings.Group;

/**
 * Connection mode drives how the visual reaches Databricks Genie.
 *  - "auto":   Use proxy when API Base URL is set, otherwise direct.
 *  - "proxy":  Force proxy mode; fail validation if API Base URL is blank.
 *  - "direct": Force browser-to-Databricks; ignore API Base URL.
 */
export type ConnectionMode = "auto" | "proxy" | "direct";

/**
 * Authentication mode used when talking to Databricks. Declared by the report
 * author so the Scope-only security badge can tell the truth:
 *  - "sharedPat": current default — one PAT for all report users. PBI RLS/OLS
 *    do NOT flow to Genie; governance must live in Unity Catalog.
 *  - "oauthObo": OAuth on-behalf-of. Each request carries the PBI user's
 *    identity; UC row filters + column masks discriminate per user. Requires
 *    a proxy build that implements token exchange (see Report Author Guide).
 */
export type AuthMode = "sharedPat" | "oauthObo";

export interface GenieVisualSettings {
    connectionMode: ConnectionMode;
    host: string;
    apiBaseUrl: string;
    assistantProfile: string;
    token: string;
    spaceId: string;
    warehouseId: string;
    proxyKey: string;
    genieFields: string;
    domainGuidance: string;
    sendContextToGenie: boolean;
    darkMode: boolean;
    showSql: boolean;
    showTrace: boolean;
    showGuidedFilters: boolean;
    allowReportActions: boolean;
    devMode: boolean;
    insightsPrompt: string;
    refreshInsights: boolean;
    ucRowFiltersEnforced: boolean;
    ucColumnMasksEnforced: boolean;
    authMode: AuthMode;
}

// ─── Group 1: Connection ─────────────────────────────────────────────────────
// Everything the visual needs to reach Databricks Genie. Grouped first because
// nothing else works until this is right. The Connection Mode dropdown at the
// top makes the author's choice explicit; the remaining fields toggle between
// "required" and "optional" based on that choice (see Report Author Guide for
// the full field-by-mode matrix).
class ConnectionGroup extends FormattingSettingsGroup {
    name = "connection";
    displayName = "Connection";
    description = "How the visual reaches Databricks Genie. Pick a Connection Mode, then fill in the fields that mode requires. See the Report Author Guide for a full comparison.";

    connectionMode = new formattingSettings.ItemDropdown({
        name: "connectionMode",
        displayName: "Connection Mode",
        description: "Auto = use proxy if API Base URL is set, otherwise direct. Proxy = route through a running proxy (API Base URL required). Direct = browser calls Databricks directly (Access Token + Space ID required).",
        items: [
            { value: "auto",   displayName: "Auto (recommended)" },
            { value: "proxy",  displayName: "Proxy (via API Base URL)" },
            { value: "direct", displayName: "Direct (browser → Databricks)" }
        ],
        value: { value: "auto", displayName: "Auto (recommended)" }
    });

    host = new formattingSettings.TextInput({
        name: "host",
        displayName: "Databricks Workspace URL *",
        description: "Required for every mode. The full Azure Databricks workspace URL, e.g. https://adb-<workspace>.<region>.azuredatabricks.net.",
        placeholder: "https://<your-workspace-host>",
        value: ""
    });

    apiBaseUrl = new formattingSettings.TextInput({
        name: "apiBaseUrl",
        displayName: "API Base URL",
        description: "Required for Proxy mode. For local proxy use http://127.0.0.1:8787. For a hosted proxy use https://your-proxy-host. Leave blank for Direct mode.",
        placeholder: "https://your-proxy-host",
        value: ""
    });

    assistantProfile = new formattingSettings.TextInput({
        name: "assistantProfile",
        displayName: "Assistant Profile",
        description: "Proxy mode only. Names a specific profile from the proxy's config.json (use when the proxy serves multiple workspaces or Genie spaces). Leave blank to use the default profile.",
        placeholder: "default",
        value: ""
    });

    token = new formattingSettings.TextInput({
        name: "token",
        displayName: "Access Token",
        description: "Required for Direct mode. A Databricks Personal Access Token that authenticates the browser call. Ignored in Proxy mode — the proxy owns authentication.",
        placeholder: "dapi••••••••••••",
        value: ""
    });

    spaceId = new formattingSettings.TextInput({
        name: "spaceId",
        displayName: "Genie Space ID",
        description: "Required for Direct mode. The Genie room or space identifier. In Proxy mode the named profile provides this automatically.",
        placeholder: "01f1••••••••••••••••••••••••••••",
        value: ""
    });

    warehouseId = new formattingSettings.TextInput({
        name: "warehouseId",
        displayName: "SQL Warehouse ID",
        description: "Optional. Direct-mode only. When provided, the visual auto-starts a stopped SQL warehouse before asking Genie, avoiding long 'waiting for compute' pauses. Leave blank to rely on Databricks' own auto-start.",
        placeholder: "6510da50329f1e85",
        value: ""
    });

    proxyKey = new formattingSettings.TextInput({
        name: "proxyKey",
        displayName: "Proxy Shared Key",
        description: "Optional. Proxy-mode only. Shared secret sent as the X-Genie-Key header. Use when your deployed proxy requires an API key. Leave blank for local/dev proxies.",
        placeholder: "(optional)",
        value: ""
    });

    slices = [
        this.connectionMode,
        this.host,
        this.apiBaseUrl,
        this.assistantProfile,
        this.token,
        this.spaceId,
        this.warehouseId,
        this.proxyKey
    ];
}

// ─── Group 2: Genie Instructions & Context ───────────────────────────────────
// What the assistant is told alongside the user's question. Grouped together
// because these three knobs shape what Genie sees on every request, and
// toggling them off is the fastest privacy control.
class InstructionsGroup extends FormattingSettingsGroup {
    name = "instructions";
    displayName = "Genie Instructions & Context";
    description = "Shape what Genie sees with every request: schema hints, domain rules, and whether Power BI context (dimensions, measures, filters) is included in the prompt.";

    genieFields = new formattingSettings.TextArea({
        name: "genieFields",
        displayName: "Genie View Fields (override)",
        description: "Optional allow-list of field names from your Genie metric view (comma- or line-separated). Leave blank to auto-sync with whatever is bound in Power BI. Fill in to surface an amber status when bound fields don't match — aggregation prefixes like 'Sum of' are ignored, so 'Sum of Sales' will still match Genie's 'sales'.",
        placeholder: "Country, Sales, Profit",
        value: ""
    });

    domainGuidance = new formattingSettings.TextArea({
        name: "domainGuidance",
        displayName: "Domain-Specific Instructions",
        description: "Instructions sent to Genie with every question — business rules, KPIs, query hints. A '## Formatting Standards' markdown table, if present, also controls how numbers display in charts and tables.",
        placeholder: "## Query Rules\n- Use MEASURE() with GROUP BY ALL\n\n## Formatting Standards\n| Range | Format | Example |\n|---|---|---|\n| < 1,000 | #,###.## | 567.89 |",
        value: ""
    });

    sendContextToGenie = new formattingSettings.ToggleSwitch({
        name: "sendContextToGenie",
        displayName: "Send Report Context",
        description: "When off, only the typed question and instructions above are sent to Genie — Power BI dimensions, measures, and filter values stay inside the report. Turn off for stricter privacy.",
        value: true
    });

    slices = [this.genieFields, this.domainGuidance, this.sendContextToGenie];
}

// ─── Group 3: AI Insights ────────────────────────────────────────────────────
// Everything specific to the AI Insights tab. The Apply/Refresh toggle lives
// here so the author can re-run insights right after editing a prompt or any
// Connection setting, without remounting the visual.
class InsightsGroup extends FormattingSettingsGroup {
    name = "aiInsights";
    displayName = "AI Insights";
    description = "Controls for the AI Insights tab. Insights auto-fire once when the visual loads; use Apply / Refresh to re-run after editing any setting.";

    insightsPrompt = new formattingSettings.TextArea({
        name: "insightsPrompt",
        displayName: "AI Insights Prompt",
        description: "Optional. Custom prompt used for the AI Insights tab. Leave blank to auto-generate a descriptive summary from bound fields.",
        placeholder: "Analyze this dataset and provide key KPIs, trends, and standout findings...",
        value: ""
    });

    // Each flip of this toggle acts as an "Apply" pulse: the visual detects the
    // value change and re-runs AI Insights with the current configuration.
    // Intentionally stateless — any transition means "re-run now".
    refreshInsights = new formattingSettings.ToggleSwitch({
        name: "refreshInsights",
        displayName: "Apply / Refresh AI Insights",
        description: "Flip this toggle (on ↔ off) after changing any setting to re-run AI Insights immediately with the current configuration. Also re-runs automatically whenever a Connection field or the prompt above is edited.",
        value: false
    });

    slices = [this.insightsPrompt, this.refreshInsights];
}

// ─── Group 4: Appearance ─────────────────────────────────────────────────────
class AppearanceGroup extends FormattingSettingsGroup {
    name = "appearance";
    displayName = "Appearance";
    description = "Visual presentation options for the report viewer.";

    darkMode = new formattingSettings.ToggleSwitch({
        name: "darkMode",
        displayName: "Dark Mode",
        description: "Switch between dark and light presentation for report readability.",
        value: true
    });

    slices = [this.darkMode];
}

// ─── Group 5: Developer & Diagnostics ────────────────────────────────────────
// Power-user toggles. Grouped together so report viewers aren't distracted.
// Developer Mode gates the on-canvas diagnostics panel; the Show-* toggles
// decide what extra context is surfaced per-message.
class DeveloperGroup extends FormattingSettingsGroup {
    name = "developer";
    displayName = "Developer & Diagnostics";
    description = "Power-user toggles for testing, troubleshooting, and controlling what extra detail is shown alongside each Genie answer.";

    showSql = new formattingSettings.ToggleSwitch({
        name: "showSql",
        displayName: "Show Generated SQL",
        description: "Display the SQL query Genie generated for each answer. Useful for analyst or developer review.",
        value: false
    });

    showTrace = new formattingSettings.ToggleSwitch({
        name: "showTrace",
        displayName: "Show Trace Controls",
        description: "Surface routing and orchestration trace details when available (proxy mode).",
        value: false
    });

    showGuidedFilters = new formattingSettings.ToggleSwitch({
        name: "showGuidedFilters",
        displayName: "Show Guided Filters",
        description: "Display guided filter selectors below the chat area. Intended for report authors who need to scope queries by region, time, or segment.",
        value: false
    });

    allowReportActions = new formattingSettings.ToggleSwitch({
        name: "allowReportActions",
        displayName: "Apply Report Filters",
        description: "Allow guided selectors inside the visual to apply Power BI filters to the surrounding report page.",
        value: true
    });

    devMode = new formattingSettings.ToggleSwitch({
        name: "devMode",
        displayName: "Developer Mode",
        description: "Shows the on-canvas diagnostics panel with setup guidance, context preview, and orchestration details.",
        value: false
    });

    slices = [
        this.showSql,
        this.showTrace,
        this.showGuidedFilters,
        this.allowReportActions,
        this.devMode
    ];
}

// ─── Group 6: Security Posture ───────────────────────────────────────────────
// Opt-in declarations the report author makes about the data path. These do
// NOT implement enforcement — they describe what governance is actually in
// place downstream, so the header badge + prompt context can reflect reality
// instead of a generic default. See docs/REPORT_AUTHOR_GUIDE.md for the
// step-by-step enablement guide (Unity Catalog row filters + column masks,
// OAuth on-behalf-of proxy wiring).
class SecurityPostureGroup extends FormattingSettingsGroup {
    name = "securityPosture";
    displayName = "Security Posture";
    description = "Declare the governance in place downstream of Genie. These toggles do not enforce anything on their own — they tell the visual what posture to advertise in the header badge and to hint to Genie in the prompt. Power BI RLS and OLS never reach Genie; enforce per-user access in Unity Catalog.";

    ucRowFiltersEnforced = new formattingSettings.ToggleSwitch({
        name: "ucRowFiltersEnforced",
        displayName: "UC Row Filters Enforced",
        description: "Turn on when the Unity Catalog tables Genie reads have ROW FILTER functions applied (typically keyed on current_user()). Updates the header badge and adds a governance hint to every Genie prompt.",
        value: false
    });

    ucColumnMasksEnforced = new formattingSettings.ToggleSwitch({
        name: "ucColumnMasksEnforced",
        displayName: "UC Column Masks Enforced",
        description: "Turn on when Unity Catalog column masks hide or redact restricted columns for non-privileged users. Updates the header badge and adds a governance hint to every Genie prompt.",
        value: false
    });

    authMode = new formattingSettings.ItemDropdown({
        name: "authMode",
        displayName: "Auth Mode",
        description: "How the request authenticates to Databricks. Shared PAT = one service identity for all users (default). OAuth on-behalf-of = per-user identity; requires a proxy build that supports token exchange (see Report Author Guide).",
        items: [
            { value: "sharedPat", displayName: "Shared PAT (default)" },
            { value: "oauthObo",  displayName: "OAuth on-behalf-of (requires proxy v2)" }
        ],
        value: { value: "sharedPat", displayName: "Shared PAT (default)" }
    });

    slices = [this.ucRowFiltersEnforced, this.ucColumnMasksEnforced, this.authMode];
}

// ─── Composite card ──────────────────────────────────────────────────────────
// The card name must stay "genieSettings" to match capabilities.json, otherwise
// existing reports lose their bound values. Individual property names on each
// Group slice also stay the same for the same reason.
class GenieSettingsCard extends FormattingSettingsCompositeCard {
    name = "genieSettings";
    displayName = "Genie Settings";
    description = "All configuration for the Genie for Power BI visual. Grouped by purpose — start with Connection, then tune Instructions and AI Insights.";
    visible = true;

    connection = new ConnectionGroup({} as any);
    instructions = new InstructionsGroup({} as any);
    aiInsights = new InsightsGroup({} as any);
    appearance = new AppearanceGroup({} as any);
    developer = new DeveloperGroup({} as any);
    securityPosture = new SecurityPostureGroup({} as any);

    groups = [
        this.connection,
        this.instructions,
        this.aiInsights,
        this.appearance,
        this.developer,
        this.securityPosture
    ];
}

export class VisualFormattingSettingsModel extends FormattingSettingsModel {
    genieSettings = new GenieSettingsCard();

    cards = [this.genieSettings];
}

export function toGenieVisualSettings(model: VisualFormattingSettingsModel): GenieVisualSettings {
    const g = model.genieSettings;
    const modeValue = (g.connection.connectionMode.value?.value ?? "auto") as ConnectionMode;
    const authValue = (g.securityPosture.authMode.value?.value ?? "sharedPat") as AuthMode;
    return {
        connectionMode: modeValue,
        host: g.connection.host.value,
        apiBaseUrl: g.connection.apiBaseUrl.value,
        assistantProfile: g.connection.assistantProfile.value,
        token: g.connection.token.value,
        spaceId: g.connection.spaceId.value,
        warehouseId: g.connection.warehouseId.value,
        proxyKey: g.connection.proxyKey.value,
        genieFields: g.instructions.genieFields.value,
        domainGuidance: g.instructions.domainGuidance.value,
        sendContextToGenie: g.instructions.sendContextToGenie.value,
        darkMode: g.appearance.darkMode.value,
        showSql: g.developer.showSql.value,
        showTrace: g.developer.showTrace.value,
        showGuidedFilters: g.developer.showGuidedFilters.value,
        allowReportActions: g.developer.allowReportActions.value,
        devMode: g.developer.devMode.value,
        insightsPrompt: g.aiInsights.insightsPrompt.value,
        refreshInsights: g.aiInsights.refreshInsights.value,
        ucRowFiltersEnforced: g.securityPosture.ucRowFiltersEnforced.value,
        ucColumnMasksEnforced: g.securityPosture.ucColumnMasksEnforced.value,
        authMode: authValue
    };
}
