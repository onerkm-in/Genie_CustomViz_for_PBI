/**
 * genie.ts - Databricks-native assistant client
 *
 * IMPORTANT: Uses XMLHttpRequest instead of fetch() because Power BI Desktop
 * custom visuals often block fetch() inside the sandboxed iframe while still
 * allowing XHR when WebAccess is declared in capabilities.json.
 */

export type UserMode = string;
export type AssistantIntent =
    | "performance"
    | "issue"
    | "risk"
    | "opportunity"
    | "drivers"
    | "leadership"
    | "scenario"
    | "summary";
export type OutputMode = "narrative" | "chart" | "table" | "sql" | "trace";

export type ConnectionMode = "auto" | "proxy" | "direct";

export interface GenieConfig {
    host: string;
    apiBaseUrl?: string;
    assistantProfile?: string;
    token: string;
    spaceId?: string;
    userMode?: UserMode;
    /** How the visual should reach Databricks. Defaults to "auto". */
    connectionMode?: ConnectionMode;
    /**
     * Optional SQL warehouse ID. When provided in direct mode the visual will
     * auto-start a stopped/terminated warehouse before sending questions, so
     * users aren't stuck waiting on "Statement is waiting for compute".
     */
    warehouseId?: string;
    /**
     * Optional shared secret sent to the proxy as X-Genie-Key. When the proxy
     * is configured to require it, missing/wrong values are rejected with 401.
     * Ignored in direct mode.
     */
    proxyKey?: string;
}

export interface AssistantAction {
    id: string;
    label: string;
    kind: "ask" | "mode";
    prompt?: string;
    intent?: AssistantIntent;
    viewMode?: OutputMode;
}

export interface AssistantHomeCard {
    label: string;
    value: string;
    detail?: string;
    tone?: "neutral" | "risk" | "opportunity";
}

export interface AssistantHomePayload {
    snapshot: AssistantHomeCard[];
    risks: string[];
    opportunities: string[];
    changes: string[];
    suggestedActions: AssistantAction[];
    generatedBy?: "proxy" | "local";
    assistantProfile?: string;
}

export interface AssistantRouteMeta {
    assistantProfile?: string;
    routedSpaceId?: string;
    routedIntent?: string;
    routeLabel?: string;
    source?: string;
}

export interface GenieMessage {
    id: string;
    status: string;
    content?: string;
    sqlQuery?: string;
    queryResult?: { columns: string[]; rows: any[][] };
    error?: string;
    trace?: string[];
    route?: AssistantRouteMeta;
    suggestedActions?: AssistantAction[];
}

export interface GenieFeedbackPayload {
    conversationId?: string | null;
    messageId?: string | null;
    rating: "up" | "down";
    comment?: string;
    question?: string;
    answer?: string;
    sql?: string;
    trace?: string[];
    scope?: string;
    assistantProfile?: string;
    routeLabel?: string;
}

interface ConversationStartResult {
    conversationId: string;
    messageId: string;
    route?: AssistantRouteMeta;
}

interface SendOptions {
    intent?: AssistantIntent;
    contextText?: string;
}

export class GenieClient {
    private host: string;
    private apiBaseUrl: string;
    private assistantProfile: string;
    private token: string;
    private spaceId: string;
    private userMode: UserMode;
    private connectionMode: ConnectionMode;
    private warehouseId: string;
    private proxyKey: string;
    /** In-flight XHRs so we can abort on client replacement / unmount. */
    private inflight: Set<XMLHttpRequest> = new Set();
    /** When true, further requests reject immediately and polling exits. */
    private cancelled: boolean = false;
    /** Memoised warehouse-state check so direct mode doesn't probe every call. */
    private warehouseKnownRunning: boolean = false;

    constructor(config: GenieConfig) {
        this.host = config.host.replace(/\/$/, "");
        this.apiBaseUrl = (config.apiBaseUrl ?? "").replace(/\/$/, "");
        this.assistantProfile = (config.assistantProfile ?? "").trim();
        this.token = config.token;
        this.spaceId = (config.spaceId ?? "").trim();
        this.userMode = config.userMode ?? "manager";
        this.connectionMode = config.connectionMode ?? "auto";
        this.warehouseId = (config.warehouseId ?? "").trim();
        this.proxyKey = (config.proxyKey ?? "").trim();
    }

    /**
     * Abort all in-flight requests and mark the client as cancelled.
     * Safe to call multiple times. After cancel(), the client should be
     * discarded — construct a new GenieClient for future requests.
     */
    cancel(): void {
        this.cancelled = true;
        for (const xhr of this.inflight) {
            try { xhr.abort(); } catch { /* ignore */ }
        }
        this.inflight.clear();
    }

    private isProxyMode(): boolean {
        // Explicit mode wins over inference.
        if (this.connectionMode === "proxy") return true;
        if (this.connectionMode === "direct") return false;
        // Auto: proxy whenever the user has supplied an API Base URL.
        return this.apiBaseUrl.length > 0;
    }

    private genieBaseUrl(): string {
        const root = this.apiBaseUrl || this.host;
        return `${root}/api/2.0/genie/spaces/${this.spaceId}`;
    }

    private assistantBaseUrl(): string {
        return `${this.apiBaseUrl}/assistant`;
    }

    private request(method: "GET" | "POST", url: string, body?: object): Promise<any> {
        return new Promise((resolve, reject) => {
            if (this.cancelled) {
                reject(new Error("GenieClient is cancelled"));
                return;
            }
            const xhr = new XMLHttpRequest();
            this.inflight.add(xhr);
            const cleanup = () => this.inflight.delete(xhr);
            xhr.open(method, url, true);
            const proxyMode = this.isProxyMode();
            if (proxyMode) {
                // Proxy routes authenticate via config.json / managed identity;
                // send only the routing headers the proxy actually consumes.
                if (this.host) {
                    xhr.setRequestHeader("X-Genie-Target-Host", this.host);
                }
                if (this.proxyKey) {
                    xhr.setRequestHeader("X-Genie-Key", this.proxyKey);
                }
                // Deliberately NOT forwarding the user's PAT to the proxy — that
                // would give the proxy a token it doesn't need and leak the
                // token via CORS/logs in non-local deployments.
            } else if (this.token.trim()) {
                // Direct mode: the PAT authenticates the call to Databricks.
                xhr.setRequestHeader("Authorization", `Bearer ${this.token}`);
            }
            xhr.setRequestHeader("Content-Type", "application/json");
            xhr.timeout = 30000;

            xhr.onload = () => {
                cleanup();
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        resolve(JSON.parse(xhr.responseText));
                    } catch {
                        resolve({ raw: xhr.responseText });
                    }
                    return;
                }

                reject(new Error(
                    `Databricks API returned ${xhr.status}: ${xhr.responseText.substring(0, 300)}`
                ));
            };

            xhr.onerror = () => {
                cleanup();
                reject(new Error(
                    "Power BI Desktop blocked the browser request before Databricks returned an HTTP response. " +
                    "This is usually a custom-visual WebAccess, TLS, proxy, or CORS/preflight restriction rather than a bad assistant profile. " +
                    "If the host is reachable outside Power BI, use a backend proxy/service instead of direct browser calls."
                ));
            };

            xhr.ontimeout = () => {
                cleanup();
                reject(new Error("Request timed out after 30 seconds. Check your network and Databricks host URL."));
            };

            xhr.onabort = () => {
                cleanup();
                reject(new Error("Request aborted"));
            };

            xhr.send(body ? JSON.stringify(body) : null);
        });
    }

    async testConnection(): Promise<{ ok: boolean; detail: string }> {
        try {
            if (this.isProxyMode()) {
                const data = await this.request(
                    "GET",
                    `${this.assistantBaseUrl()}/capabilities?assistantProfile=${encodeURIComponent(this.assistantProfile || "default")}`
                );
                return {
                    ok: true,
                    detail: `Connected through assistant profile ${(data.assistantProfile ?? this.assistantProfile) || "default"}.`
                };
            }

            const data = await this.request("GET", `${this.genieBaseUrl()}/conversations`);
            return {
                ok: true,
                detail: `Connected. ${(data.conversations || []).length} existing conversation(s) found.`
            };
        } catch (err: any) {
            return { ok: false, detail: err?.message ?? "Unknown error" };
        }
    }

    async getHome(reportContext: unknown): Promise<AssistantHomePayload | null> {
        if (!this.isProxyMode()) {
            return null;
        }

        return this.request("POST", `${this.assistantBaseUrl()}/home`, {
            assistantProfile: this.assistantProfile,
            userMode: this.userMode,
            spaceId: this.spaceId,
            reportContext
        });
    }

    async startConversation(content: string, options?: SendOptions): Promise<ConversationStartResult> {
        if (this.isProxyMode()) {
            const data = await this.request("POST", `${this.assistantBaseUrl()}/conversations/start`, {
                assistantProfile: this.assistantProfile,
                userMode: this.userMode,
                spaceId: this.spaceId,
                content,
                intent: options?.intent,
                contextText: options?.contextText
            });
            return this.parseConversationResult(data);
        }

        if (this.warehouseId && !this.warehouseKnownRunning) {
            await this.ensureDirectWarehouseRunning();
        }
        const data = await this.request("POST", `${this.genieBaseUrl()}/start-conversation`, { content });
        return this.parseConversationResult(data);
    }

    async sendMessage(conversationId: string, content: string, options?: SendOptions): Promise<ConversationStartResult> {
        if (this.isProxyMode()) {
            const data = await this.request(
                "POST",
                `${this.assistantBaseUrl()}/conversations/${conversationId}/messages`,
                {
                    assistantProfile: this.assistantProfile,
                    userMode: this.userMode,
                    content,
                    intent: options?.intent,
                    contextText: options?.contextText
                }
            );
            return this.parseConversationResult({ ...data, conversation_id: conversationId });
        }

        if (this.warehouseId && !this.warehouseKnownRunning) {
            await this.ensureDirectWarehouseRunning();
        }
        const data = await this.request(
            "POST",
            `${this.genieBaseUrl()}/conversations/${conversationId}/messages`,
            { content }
        );
        return this.parseConversationResult({ ...data, conversation_id: conversationId });
    }

    /**
     * Direct-mode parity with the proxy's ensureWarehouseRunning: when a
     * warehouseId is configured, check its state and issue a best-effort
     * start if it's STOPPED/TERMINATED. Polling is capped short because the
     * visual's XHR timeout is 30s — Databricks itself will still queue the
     * statement, we just want to nudge a cold warehouse awake and surface
     * a clear error if the caller lacks permission.
     *
     * No-op when no warehouseId is configured; the statement will then wait
     * on Databricks' own auto-start (which can be slow or disabled).
     */
    private async ensureDirectWarehouseRunning(): Promise<void> {
        if (!this.warehouseId || this.warehouseKnownRunning) return;
        try {
            const info = await this.request(
                "GET",
                `${this.host}/api/2.0/sql/warehouses/${encodeURIComponent(this.warehouseId)}`
            );
            const state = String(info?.state ?? "").toUpperCase();
            if (state === "RUNNING") {
                this.warehouseKnownRunning = true;
                return;
            }
            if (state === "STOPPED" || state === "TERMINATED") {
                // Fire-and-forget start; Databricks queues and returns quickly.
                await this.request(
                    "POST",
                    `${this.host}/api/2.0/sql/warehouses/${encodeURIComponent(this.warehouseId)}/start`,
                    {}
                );
                // Don't set warehouseKnownRunning — let the next call reconfirm.
            }
            // Other states (STARTING, etc.) are left to Databricks.
        } catch {
            // Non-fatal: if probing/starting the warehouse fails we still
            // attempt the Genie call and surface Databricks' own error.
        }
    }

    async waitForMessageWithProgress(
        conversationId: string,
        messageId: string,
        onProgress?: (status: string, raw: any) => void
    ): Promise<GenieMessage> {
        const maxAttempts = 200;
        let consecutiveErrors = 0;
        let lastError: Error | null = null;
        // Adaptive backoff: fast polls while the response is likely near
        // completion, then ramp to the original 1500 ms steady state. This
        // shaves several seconds off short-answer responses without adding
        // load for long-running queries.
        const pollDelayMs = (attempt: number): number => {
            if (attempt < 3) return 400;
            if (attempt < 8) return 800;
            return 1500;
        };
        for (let i = 0; i < maxAttempts; i++) {
            if (this.cancelled) {
                throw new Error("Polling cancelled");
            }
            await sleep(pollDelayMs(i));
            try {
                const pollUrl = this.isProxyMode()
                    ? `${this.assistantBaseUrl()}/conversations/${conversationId}/messages/${messageId}` +
                      `?assistantProfile=${encodeURIComponent(this.assistantProfile)}&spaceId=${encodeURIComponent(this.spaceId)}`
                    : `${this.genieBaseUrl()}/conversations/${conversationId}/messages/${messageId}`;
                const data = await this.request("GET", pollUrl);

                consecutiveErrors = 0;
                lastError = null;
                const status: string = (data.status ?? "").toUpperCase();
                onProgress?.(status, data);
                if (status === "COMPLETED" || status === "FAILED" || status === "CANCELLED") {
                    return this.parseMessage(data);
                }
            } catch (err: any) {
                lastError = err instanceof Error ? err : new Error(String(err));
                consecutiveErrors += 1;
                // Surface persistent errors (not transient). Abort immediately
                // on cancel. Bail after 3 consecutive failures so the user
                // sees the real error rather than waiting 5 minutes.
                if (lastError.message?.includes("cancelled") || lastError.message?.includes("aborted")) {
                    throw lastError;
                }
                if (consecutiveErrors >= 3) {
                    throw new Error(`Genie polling failed after ${consecutiveErrors} attempts: ${lastError.message}`);
                }
                // Emit a progress event so the UI can surface transient retry state.
                onProgress?.("RETRYING", { error: lastError.message, attempt: consecutiveErrors });
            }
        }

        throw new Error(
            lastError
                ? `Genie response timed out after 5 minutes. Last error: ${lastError.message}`
                : "Genie response timed out after 5 minutes."
        );
    }

    async submitFeedback(payload: GenieFeedbackPayload): Promise<boolean> {
        if (!this.apiBaseUrl) {
            return false;
        }

        await this.request("POST", `${this.apiBaseUrl}/feedback`, payload);
        return true;
    }

    private parseConversationResult(data: any): ConversationStartResult {
        return {
            conversationId: data.conversation_id ?? data.conversation?.id ?? "",
            messageId: data.message_id ?? data.message?.id ?? data.id ?? "",
            route: parseRouteMeta(data)
        };
    }

    private parseMessage(data: any): GenieMessage {
        const msg: GenieMessage = {
            id: data.id ?? data.message_id ?? "",
            status: data.status ?? "UNKNOWN",
            trace: data.assistant_meta?.trace ?? data.trace,
            route: parseRouteMeta(data),
            suggestedActions: data.suggested_actions ?? data.assistant_meta?.suggestedActions
        };

        if (data.attachments) {
            for (const att of data.attachments) {
                if (att.text?.content) {
                    msg.content = att.text.content;
                }
                if (att.query?.query) {
                    msg.sqlQuery = att.query.query;
                }
                if (att.query?.result?.data_table && att.query?.result?.columns) {
                    msg.queryResult = {
                        columns: att.query.result.columns.map((c: any) => c.name || c),
                        rows: att.query.result.data_table
                    };
                }
            }
        }

        if (!msg.content && data.content) {
            msg.content = data.content;
        }

        if (!msg.queryResult && data.query_result?.rows && data.query_result?.columns) {
            msg.queryResult = {
                columns: data.query_result.columns,
                rows: data.query_result.rows
            };
        }

        if (!msg.sqlQuery && data.sql_query) {
            msg.sqlQuery = data.sql_query;
        }

        if (data.status === "FAILED") {
            msg.error = data.error ?? "Genie returned an error.";
        }

        return msg;
    }
}

function parseRouteMeta(data: any): AssistantRouteMeta | undefined {
    const raw = data.assistant_meta ?? data.route ?? {};
    if (!raw || Object.keys(raw).length === 0) {
        return undefined;
    }

    return {
        assistantProfile: raw.assistantProfile ?? raw.assistant_profile,
        routedSpaceId: raw.routedSpaceId ?? raw.routed_space_id ?? raw.spaceId,
        routedIntent: raw.routedIntent ?? raw.routed_intent,
        routeLabel: raw.routeLabel ?? raw.route_label,
        source: raw.source
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
