import powerbi from "powerbi-visuals-api";
import IFilter = powerbi.IFilter;
import * as React from "react";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot, Root } from "react-dom/client";
import { FormattingSettingsService } from "powerbi-visuals-utils-formattingmodel";

import "../style/visual.less";

import { buildContext, buildGovernancePosture, ContextSummary, FilterDimension, safeContextText } from "./contextBuilder";
import {
    AssistantAction,
    AssistantHomePayload,
    AssistantIntent,
    GenieClient,
    GenieMessage,
    OutputMode,
    UserMode
} from "./genie";
import {
    GenieVisualSettings,
    toGenieVisualSettings,
    VisualFormattingSettingsModel
} from "./settings";
import {
    ALL_FILTER_VALUE,
    AREA_PROMPTS,
    areFilterSelectionsEqual,
    analyzeDataShape,
    buildBasicFilter,
    buildBarStyle,
    buildFullContext,
    buildGenieRequest,
    buildHomeContextPayload,
    buildInsightsPrompt,
    buildInsightsStagePrompts,
    buildLinePoints,
    buildLocalHomeModel,
    CHART_OPTIONS,
    collectHighlights,
    computePointY,
    copyText,
    createLocalId,
    createRiskInsights,
    createOpportunityInsights,
    createChangeInsights,
    dedupeActions,
    describeScope,
    detectNumericColumns,
    extractChartSeries,
    extractClarifyingActions,
    formatCell,
    formatChartDate,
    formatCellForTooltip,
    formatGenieStatus,
    formatNumber,
    formatRelativeTime,
    formatTableAsCsv,
    formatTableNumber,
    getAvailableMessageViews,
    getChartRange,
    getConfigIssues,
    getConfigWarnings,
    computeConnectionStatus,
    getDefaultViewMode,
    getRoleSubtitle,
    getYAxisTicks,
    highlightSql,
    INSIGHTS_PROMPT_SUGGESTIONS,
    isClarifyingQuestion,
    ISO_DATE_RE,
    isNumericString,
    mapAreaToIntent,
    mergeHomePayload,
    normalizeText,
    normalizeUserMode,
    parseFormatRules,
    pickGuidedFilters,
    pruneUnavailableFilters,
    setActiveFormatRules,
    STATIC_ACTIONS,
    titleCase,
    validateAssignedFields,
    type ChartKind,
    type ChartRange,
    type ChartSeriesPoint,
    type ClusteredSeriesPoint,
    type DataShape,
    type FormatRule,
    type GuidedArea,
} from "./visualHelpers";

import IViewport = powerbi.IViewport;
import IVisual = powerbi.extensibility.visual.IVisual;
import IVisualHost = powerbi.extensibility.visual.IVisualHost;
import VisualConstructorOptions = powerbi.extensibility.visual.VisualConstructorOptions;
import VisualUpdateOptions = powerbi.extensibility.visual.VisualUpdateOptions;
type MessageRole = "assistant" | "user" | "system";

interface ChatMessageViewModel extends GenieMessage {
    role: MessageRole;
    viewMode?: OutputMode;
    feedback?: "up" | "down";
    sourceQuestion?: string;
    statusSteps?: string[];
    currentStatus?: string;
}

interface AppProps {
    settings: GenieVisualSettings;
    context: ContextSummary;
    host: IVisualHost;
    viewport: IViewport;
    configIssues: string[];
    configWarnings: string[];
}

export class Visual implements IVisual {
    private readonly host: IVisualHost;
    private readonly root: Root;
    private readonly formattingSettingsService: FormattingSettingsService;
    private formattingSettingsModel: VisualFormattingSettingsModel;

    constructor(options: VisualConstructorOptions) {
        this.host = options.host;
        this.root = createRoot(options.element);
        this.formattingSettingsService = new FormattingSettingsService(this.host.createLocalizationManager());
        this.formattingSettingsModel = new VisualFormattingSettingsModel();
    }

    public update(options: VisualUpdateOptions): void {
        const dataView = options.dataViews?.[0];
        if (dataView) {
            this.formattingSettingsModel = this.formattingSettingsService.populateFormattingSettingsModel(
                VisualFormattingSettingsModel,
                dataView
            );
        }

        const settings = toGenieVisualSettings(this.formattingSettingsModel);
        const context = buildContext(dataView, collectHighlights(dataView));
        // Prepend the author-declared governance posture so Genie sees the
        // same trust boundary the header badge advertises. Emits nothing for
        // the default Shared-PAT + UC-off state, keeping the prompt lean.
        const governanceText = buildGovernancePosture({
            ucRowFiltersEnforced: settings.ucRowFiltersEnforced,
            ucColumnMasksEnforced: settings.ucColumnMasksEnforced,
            authMode: settings.authMode
        });
        if (governanceText) {
            context.contextText = [governanceText, context.contextText].filter(Boolean).join("\n\n");
            context.safeContextText = safeContextText(context.contextText);
        }
        const configIssues = getConfigIssues(settings);
        // Field-binding mismatches are informational: the visual still works,
        // but the author should either add the names to the override list or
        // clear it to re-enable auto-sync. Route as a warning (amber pill) not
        // a blocking error (red pill).
        const configWarnings = [
            ...getConfigWarnings(settings),
            ...validateAssignedFields(context, settings.genieFields)
        ];
        const props: AppProps = {
            settings,
            context,
            host: this.host,
            viewport: options.viewport,
            configIssues,
            configWarnings
        };

        this.root.render(<App {...props} />);
    }

    public getFormattingModel() {
        return this.formattingSettingsService.buildFormattingModel(this.formattingSettingsModel);
    }

    public destroy(): void {
        this.root.unmount();
    }
}

function App(props: AppProps) {
    const roleMode = normalizeUserMode(props.context.dataUserRole || "manager");
    const compact = props.viewport.width < 600;
    const canShowSql = props.settings.showSql || roleMode === "analyst";
    const canShowTrace = props.settings.showTrace || props.settings.devMode || roleMode === "analyst";
    const guidedFilters = useMemo(
        () => pickGuidedFilters(props.context.availableFilters),
        [props.context.availableFilters]
    );
    const clientRef = useRef<GenieClient | null>(null);
    const appliedFiltersRef = useRef<Record<string, IFilter>>({});
    const chatRef = useRef<HTMLDivElement | null>(null);
    const [area, setArea] = useState<GuidedArea>("performance");
    const [selectedFilters, setSelectedFilters] = useState<Record<string, string>>({});
    const [showFilters, setShowFilters] = useState(true);
    const [home, setHome] = useState<AssistantHomePayload>(() => buildLocalHomeModel(props.context, roleMode));
    const [messages, setMessages] = useState<ChatMessageViewModel[]>([]);
    const [conversationId, setConversationId] = useState("");
    const [question, setQuestion] = useState("");
    const [busy, setBusy] = useState(false);
    const [devPanel, setDevPanel] = useState<"" | "diagnostics" | "session">("");
    const [showDevModal, setShowDevModal] = useState(false);
    const [activeTab, setActiveTab] = useState<"insights" | "chat">("insights");
    const [insightsResult, setInsightsResult] = useState<ChatMessageViewModel | null>(null);
    const [insightsBusy, setInsightsBusy] = useState(false);
    const [insightsGeneratedAt, setInsightsGeneratedAt] = useState<number | null>(null);
    const [insightsCustomPrompt, setInsightsCustomPrompt] = useState("");
    const [insightsActivePromptId, setInsightsActivePromptId] = useState<string | null>(null);
    // Progressive load: one Genie call per section. Each stage independently
    // goes "pending" → "running" → "done" | "error" so the UI can paint cards
    // as they arrive. The number of stages is driven by buildInsightsStagePrompts
    // (currently 6: headline, kpis, trends, drivers, risks, actions). When
    // overridePrompt is used (chips / custom prompt) we collapse to a single
    // stage — chip prompts don't follow the fixed `## HEADING` structure.
    type StageStatus = "idle" | "pending" | "running" | "done" | "error";
    const [stageStatuses, setStageStatuses] = useState<StageStatus[]>([]);
    const [pendingStageTitles, setPendingStageTitles] = useState<string[]>([]);
    // Tick every 15s so the "N seconds ago" label in the insights header stays fresh
    // without burning CPU.
    const [nowTick, setNowTick] = useState(Date.now());
    useEffect(() => {
        const id = window.setInterval(() => setNowTick(Date.now()), 15000);
        return () => window.clearInterval(id);
    }, []);
    const [insightsElapsed, setInsightsElapsed] = useState(0);
    const insightsStartTimeRef = useRef<number>(0);
    useEffect(() => {
        if (!insightsBusy) { setInsightsElapsed(0); return; }
        insightsStartTimeRef.current = Date.now();
        const id = window.setInterval(() => {
            setInsightsElapsed(Math.floor((Date.now() - insightsStartTimeRef.current) / 1000));
        }, 1000);
        return () => window.clearInterval(id);
    }, [insightsBusy]);
    const insightsFiredRef = useRef(false);
    const sessionLogRef = useRef<string[]>([]);
    const [sessionLogVersion, setSessionLogVersion] = useState(0);
    const logSession = useCallback((level: "INFO" | "ERROR" | "WARN", message: string) => {
        const ts = new Date().toISOString().slice(11, 23);
        sessionLogRef.current.push(`[${ts}] ${level}: ${message}`);
        if (sessionLogRef.current.length > 200) sessionLogRef.current.splice(0, 50);
        setSessionLogVersion(v => v + 1);
    }, []);
    const copySessionLog = useCallback(() => {
        const text = sessionLogRef.current.join("\n");
        if (navigator.clipboard) {
            void navigator.clipboard.writeText(text).catch(() => {});
        }
    }, []);
    const currentScope = describeScope(selectedFilters, guidedFilters);
    const promptContextPreview = useMemo(
        () => buildFullContext(
            props.context,
            selectedFilters,
            props.settings.domainGuidance,
            props.settings.sendContextToGenie
        ),
        [
            props.context,
            selectedFilters,
            props.settings.domainGuidance,
            props.settings.sendContextToGenie
        ]
    );

    const formatRules = useMemo(
        () => parseFormatRules(props.settings.domainGuidance),
        [props.settings.domainGuidance]
    );
    // Apply parsed format rules as an effect (not during render) so that
    // React's concurrent rendering / Strict Mode double-invocation does not
    // corrupt the module-scoped rules state in visualHelpers.
    useEffect(() => {
        setActiveFormatRules(formatRules);
    }, [formatRules]);

    useEffect(() => {
        clientRef.current = new GenieClient({
            host: props.settings.host,
            apiBaseUrl: props.settings.apiBaseUrl,
            assistantProfile: props.settings.assistantProfile,
            token: props.settings.token,
            spaceId: props.settings.spaceId,
            warehouseId: props.settings.warehouseId,
            proxyKey: props.settings.proxyKey,
            userMode: roleMode,
            connectionMode: props.settings.connectionMode
        });
        return () => {
            // Cancel any in-flight requests owned by the previous client so
            // settings changes don't leave orphaned XHRs.
            clientRef.current?.cancel?.();
        };
    }, [
        props.settings.host,
        props.settings.apiBaseUrl,
        props.settings.assistantProfile,
        props.settings.token,
        props.settings.spaceId,
        props.settings.warehouseId,
        props.settings.proxyKey,
        props.settings.connectionMode,
        roleMode
    ]);

    // Prune any filter selections that reference dimensions no longer available.
    // Separated from the home-fetch effect so it doesn't re-fire on every
    // selectedFilters change (which would otherwise be a dependency loop).
    useEffect(() => {
        setSelectedFilters(previous => {
            const next = pruneUnavailableFilters(previous, guidedFilters);
            return areFilterSelectionsEqual(previous, next) ? previous : next;
        });
    }, [guidedFilters]);

    // Fetch (or rebuild) the Home snapshot payload whenever inputs change.
    useEffect(() => {
        const localHome = buildLocalHomeModel(props.context, roleMode);
        startTransition(() => setHome(localHome));

        if (!props.settings.apiBaseUrl.trim() || !props.settings.sendContextToGenie) {
            return;
        }

        const client = clientRef.current;
        if (!client) {
            return;
        }

        let cancelled = false;
        client.getHome({
            ...buildHomeContextPayload(
                props.context,
                selectedFilters,
                guidedFilters,
                roleMode,
                currentScope,
                promptContextPreview
            )
        }).then(remoteHome => {
            if (!cancelled && remoteHome) {
                startTransition(() => setHome(mergeHomePayload(localHome, remoteHome)));
            }
        }).catch(() => undefined);

        return () => {
            cancelled = true;
        };
    }, [
        props.context,
        guidedFilters,
        promptContextPreview,
        props.settings.apiBaseUrl,
        props.settings.sendContextToGenie,
        roleMode,
        selectedFilters,
        currentScope
    ]);

    useEffect(() => {
        const node = chatRef.current;
        if (node) {
            node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
        }
    }, [messages.length]);

    const isConfigured = props.settings.apiBaseUrl.trim().length > 0
        ? Boolean(props.settings.host.trim() && (props.settings.assistantProfile.trim().length > 0 || props.settings.spaceId.trim().length > 0))
        : Boolean(props.settings.host.trim() && props.settings.token.trim() && props.settings.spaceId.trim());

    const runAssistant = async (input: string, intent: AssistantIntent) => {
        const trimmed = input.trim();
        const client = clientRef.current;
        if (!trimmed || !client || !isConfigured || busy) {
            return;
        }

        const userMessage: ChatMessageViewModel = {
            id: createLocalId("user"),
            role: "user",
            status: "COMPLETED",
            content: trimmed
        };
        const pendingId = createLocalId("pending");

        setBusy(true);
        logSession("INFO", `Question: ${trimmed.slice(0, 120)}${trimmed.length > 120 ? "..." : ""}`);
        setMessages(previous => [...previous, userMessage, {
            id: pendingId,
            role: "assistant",
            status: "RUNNING",
            content: "Looking into your question…",
            viewMode: "narrative",
            sourceQuestion: trimmed,
            currentStatus: "Getting started…",
            statusSteps: ["Getting started…"]
        }]);

        try {
            const request = buildGenieRequest(
                trimmed,
                intent,
                props.context,
                selectedFilters,
                props.settings.domainGuidance,
                props.settings.sendContextToGenie,
                { omitDomainGuidance: !!conversationId }
            );
            // contextText is intentionally empty: buildGenieRequest already embeds
            // context + guidance into `content`. Sending it again via the proxy's
            // contextText field would double the prompt (and the token bill).
            const start = conversationId
                ? await client.sendMessage(conversationId, request, { intent, contextText: "" })
                : await client.startConversation(request, { intent, contextText: "" });
            const resolvedConversationId = start.conversationId || conversationId;
            if (resolvedConversationId) {
                setConversationId(resolvedConversationId);
            }

            const response = await client.waitForMessageWithProgress(
                resolvedConversationId,
                start.messageId,
                (progress) => {
                    setMessages(prev => prev.map(m => {
                        if (m.id !== pendingId) return m;
                        const steps = m.statusSteps ?? [];
                        const label = formatGenieStatus(progress);
                        if (!steps.includes(label)) {
                            return { ...m, currentStatus: label, statusSteps: [...steps, label] };
                        }
                        return { ...m, currentStatus: label };
                    }));
                }
            );

            setMessages(previous => previous.map(message => {
                if (message.id !== pendingId) return message;
                const enrichedActions = (response.suggestedActions?.length)
                    ? response.suggestedActions
                    : isClarifyingQuestion(response)
                        ? extractClarifyingActions(response.content || "", trimmed)
                        : undefined;
                return {
                    ...response,
                    id: response.id || pendingId,
                    role: "assistant" as MessageRole,
                    viewMode: getDefaultViewMode(response, canShowSql, canShowTrace),
                    sourceQuestion: trimmed,
                    suggestedActions: enrichedActions ?? response.suggestedActions
                };
            }));
            logSession("INFO", `Response received (conv=${resolvedConversationId})`);
            setQuestion("");
        } catch (error: any) {
            const errMsg = error?.message ?? "The assistant request failed.";
            logSession("ERROR", errMsg);
            setMessages(previous => previous.map(message =>
                message.id === pendingId
                    ? {
                        id: pendingId,
                        role: "system",
                        status: "FAILED",
                        content: errMsg
                    }
                    : message
            ));
        } finally {
            setBusy(false);
        }
    };

    const handleFilterChange = (filter: FilterDimension, value: string) => {
        setSelectedFilters(previous => ({ ...previous, [filter.key]: value }));
        if (!props.settings.allowReportActions || !filter.target) {
            return;
        }

        if (value === ALL_FILTER_VALUE) {
            const existing = appliedFiltersRef.current[filter.key];
            if (existing) {
                props.host.applyJsonFilter(existing, "general", "filter", powerbi.FilterAction.remove);
                delete appliedFiltersRef.current[filter.key];
            }
            return;
        }

        const basicFilter = buildBasicFilter(filter.target, value);
        appliedFiltersRef.current[filter.key] = basicFilter;
        props.host.applyJsonFilter(basicFilter, "general", "filter", powerbi.FilterAction.merge);
    };

    const clearFilters = () => {
        Object.values(appliedFiltersRef.current).forEach(filter =>
            props.host.applyJsonFilter(filter, "general", "filter", powerbi.FilterAction.remove)
        );
        appliedFiltersRef.current = {};
        setSelectedFilters({});
    };

    const handleSuggestedAction = (action: AssistantAction) => {
        if (action.kind === "mode") {
            const latestAssistant = [...messages].reverse().find(message => message.role === "assistant");
            if (!latestAssistant || !action.viewMode) {
                return;
            }
            setMessages(previous => previous.map(message =>
                message.id === latestAssistant.id ? { ...message, viewMode: action.viewMode } : message
            ));
            return;
        }

        void runAssistant(action.prompt ?? action.label, action.intent ?? mapAreaToIntent(area));
    };

    const handleFeedback = async (message: ChatMessageViewModel, rating: "up" | "down") => {
        setMessages(previous => previous.map(entry =>
            entry.id === message.id ? { ...entry, feedback: rating } : entry
        ));

        const client = clientRef.current;
        if (!client) {
            return;
        }

        try {
            const stored = await client.submitFeedback({
                conversationId: conversationId || null,
                messageId: message.id || null,
                rating,
                question: message.sourceQuestion,
                answer: message.content,
                sql: message.sqlQuery,
                trace: message.trace,
                scope: currentScope,
                assistantProfile: message.route?.assistantProfile ?? props.settings.assistantProfile,
                routeLabel: message.route?.routeLabel
            });
            logSession("INFO", stored ? "Feedback saved to proxy log." : "Feedback capture is available when the proxy is enabled.");
        } catch {
            logSession("WARN", "Feedback could not be saved.");
        }
    };

    const latestAssistantMsg = [...messages].reverse().find(m => m.role === "assistant");
    const contextActions = latestAssistantMsg?.suggestedActions?.length
        ? latestAssistantMsg.suggestedActions
        : [];
    const latestActions = contextActions.length > 0
        ? dedupeActions(contextActions)
        : dedupeActions([...STATIC_ACTIONS, ...(home.suggestedActions ?? [])]);

    // ── AI Insights runner ────────────────────────────────────────────────────
    // Three-stage progressive load for sub-6s first paint:
    //   Stage 1 — HEADLINE + KPI SNAPSHOT   (what happened)
    //   Stage 2 — TRENDS + DRIVERS          (why)
    //   Stage 3 — RISKS + RECOMMENDED ACTIONS (so what)
    //
    // Each stage is an independent Genie call; as each returns its content is
    // appended to insightsResult.content (already uses `## HEADING` splitter
    // in renderInsightsSections) and the corresponding stageNStatus flips to
    // "done". Pending stages render as skeleton cards.
    //
    // `overridePrompt` (chip or custom prompt) collapses to a single Stage 1
    // call — the chips don't follow the fixed section structure.
    const runInsights = useCallback((overridePrompt?: string) => {
        const client = clientRef.current;
        if (!client || !isConfigured) return;

        setInsightsBusy(true);
        setInsightsResult({
            id: createLocalId("insights"),
            role: "assistant",
            status: "RUNNING",
            content: "",
            viewMode: "narrative",
            currentStatus: "Connecting to Genie…",
            statusSteps: ["Connecting to Genie…"]
        });

        const hasOverride = !!(overridePrompt && overridePrompt.trim());
        const stagePrompts = buildInsightsStagePrompts(props.context, roleMode);
        const prompts: string[] = hasOverride
            ? [buildInsightsPrompt(props.context, overridePrompt, roleMode)]
            : stagePrompts.stages;
        const titles: string[] = hasOverride ? ["RESPONSE"] : stagePrompts.titles;

        // Initialise per-stage status. Stage 0 starts "running", the rest
        // "pending" so skeleton cards render immediately.
        const initialStatuses: StageStatus[] = prompts.map((_, i) => i === 0 ? "running" : "pending");
        setStageStatuses(initialStatuses);
        setPendingStageTitles(titles);

        // Local mirror of stage statuses so the error handler can find the
        // running stage without waiting for React state to flush.
        const statusesRef: StageStatus[] = [...initialStatuses];
        const updateStatus = (index: number, next: StageStatus) => {
            statusesRef[index] = next;
            setStageStatuses(prev => {
                const copy = [...prev];
                copy[index] = next;
                return copy;
            });
        };

        // contentParts holds one slot per stage. Stages write to their own
        // slot independently so parallel calls never clobber each other.
        // After each write we join non-empty parts in index order so the
        // rendered sections always appear in the correct sequence regardless
        // of which stage finishes first.
        const contentParts: string[] = new Array(prompts.length).fill("");
        const joinParts = () => contentParts.filter(Boolean).join("\n\n");

        const runStage = async (index: number): Promise<void> => {
            updateStatus(index, "running");
            // Only the first stage of each batch carries domain guidance —
            // later stages are fresh conversations anyway so the guidance
            // is not needed again (saves tokens per call).
            const includeGuidance = index === 0;
            const req = buildGenieRequest(
                prompts[index],
                "summary",
                props.context,
                selectedFilters,
                includeGuidance ? props.settings.domainGuidance : "",
                props.settings.sendContextToGenie
            );
            const start = await client.startConversation(req, { intent: "summary", contextText: "" });
            const response = await client.waitForMessageWithProgress(
                start.conversationId,
                start.messageId,
                (progress) => {
                    const label = formatGenieStatus(progress);
                    setInsightsResult(prev => {
                        if (!prev) return prev;
                        const elapsed = Math.floor((Date.now() - insightsStartTimeRef.current) / 1000);
                        const stageLabel = prompts.length > 1 ? `Stage ${index + 1} — ${elapsed}s: ${label}` : label;
                        const steps = prev.statusSteps ?? [];
                        if (!steps.includes(stageLabel)) {
                            return { ...prev, currentStatus: stageLabel, statusSteps: [...steps, stageLabel] };
                        }
                        return { ...prev, currentStatus: stageLabel };
                    });
                }
            );
            contentParts[index] = (response.content ?? "").trim();
            const assembled = joinParts();
            setInsightsResult(prev => ({
                ...(prev ?? { id: createLocalId("insights"), role: "assistant" } as ChatMessageViewModel),
                id: prev?.id || response.id,
                role: "assistant",
                // Mark COMPLETED only when the last stage slot is filled
                status: contentParts.every(p => p !== "") ? (response.status || "COMPLETED") : "RUNNING",
                content: assembled,
                viewMode: getDefaultViewMode(response, canShowSql, canShowTrace),
                sqlQuery: prev?.sqlQuery || response.sqlQuery,
                queryResult: prev?.queryResult || response.queryResult,
                trace: prev?.trace || response.trace
            }));
            updateStatus(index, "done");
        };

        (async () => {
            try {
                if (prompts.length <= 1) {
                    // Single-stage path (override prompts, chips) — no batching needed.
                    await runStage(0);
                } else {
                    // 1-2-2 batch strategy:
                    //   Stage 0 (HEADLINE + KPI SNAPSHOT) fires alone first — one cold-start,
                    //   first visible content as soon as it lands (~15-20s).
                    //   Remaining stages fire in pairs with 2s inter-batch pause to stay
                    //   well under the 5 req/min/workspace rate limit.
                    const INTER_BATCH_DELAY_MS = 2000;
                    await runStage(0);
                    await new Promise(r => setTimeout(r, INTER_BATCH_DELAY_MS));
                    for (let b = 1; b < prompts.length; b += 2) {
                        const batch = [runStage(b)];
                        if (b + 1 < prompts.length) batch.push(runStage(b + 1));
                        await Promise.all(batch);
                        if (b + 2 < prompts.length) {
                            await new Promise(r => setTimeout(r, INTER_BATCH_DELAY_MS));
                        }
                    }
                }
                setInsightsGeneratedAt(Date.now());
                logSession("INFO", `AI Insights generated (${prompts.length} stage${prompts.length > 1 ? "s" : ""}, 1-2-2 batch).`);
            } catch (error: any) {
                // Mark any still-running stage as errored; completed stages
                // keep their content visible so the user sees partial results.
                statusesRef.forEach((s, i) => { if (s === "running") updateStatus(i, "error"); });
                setInsightsResult(prev => prev && prev.content
                    ? { ...prev, status: "COMPLETED" } // keep partial
                    : {
                        id: prev?.id ?? createLocalId("insights"),
                        role: "system",
                        status: "FAILED",
                        content: error?.message ?? "Failed to generate AI Insights."
                    });
                logSession("ERROR", `AI Insights failed: ${error?.message ?? "Unknown error"}`);
            } finally {
                setInsightsBusy(false);
            }
        })();
    }, [isConfigured, props.context, props.settings, selectedFilters, roleMode, canShowSql, canShowTrace]);

    // ── AI Insights auto-fire ─────────────────────────────────────────────────
    useEffect(() => {
        if (insightsFiredRef.current || !isConfigured || insightsBusy) return;
        if (!clientRef.current) return;

        insightsFiredRef.current = true;
        runInsights();
    }, [isConfigured]);

    // Apply / Refresh pulse ── watching the format-pane "Apply / Refresh AI Insights"
    // toggle (and the actual connection settings) so the author can re-run insights
    // after editing any Genie setting. Any change to these inputs clears the
    // one-shot gate and drops the current insights result so the auto-fire effect
    // above runs again on the next render.
    const firstRefreshRun = useRef(true);
    useEffect(() => {
        // Skip the initial render so we don't double-fire at mount.
        if (firstRefreshRun.current) {
            firstRefreshRun.current = false;
            return;
        }
        insightsFiredRef.current = false;
        setInsightsResult(null);
        setStageStatuses([]);
        setPendingStageTitles([]);
        logSession("INFO", "Apply/Refresh pulse — re-running AI Insights.");
    }, [
        props.settings.refreshInsights,
        props.settings.connectionMode,
        props.settings.host,
        props.settings.apiBaseUrl,
        props.settings.assistantProfile,
        props.settings.token,
        props.settings.spaceId,
        props.settings.insightsPrompt
    ]);

    return (
        <div className={`gn-shell${props.settings.darkMode ? " gn-shell--dark" : ""}${compact ? " gn-compact" : ""}`}>
            <div className="gn-header">
                <div className="gn-header-left">
                    <span className="gn-logo"><svg aria-hidden="true" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3 3h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-4l-3 3v-3H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="#fff"/><path d="M10 5l.9 2.1L13 8l-2.1.9L10 11l-.9-2.1L7 8l2.1-.9L10 5z" fill="currentColor"/></svg></span>
                    <span className="gn-header-title">Genie for Power BI</span>
                </div>
                <div className="gn-header-tabs">
                    <button
                        className={`gn-header-tab${activeTab === "insights" ? " gn-header-tab--active" : ""}`}
                        onClick={() => setActiveTab("insights")}
                    >
                        ✨ AI Insights
                    </button>
                    <button
                        className={`gn-header-tab${activeTab === "chat" ? " gn-header-tab--active" : ""}`}
                        onClick={() => setActiveTab("chat")}
                    >
                        💬 Chat
                    </button>
                </div>
                <div className="gn-header-right">
                    {(() => {
                        // Compose the security-posture badge from the author's
                        // declarations. Tiers:
                        //   Shared PAT + UC off          -> 🛡 Scope-only (default, honest)
                        //   Shared PAT + UC row/mask on  -> 🔒 UC-enforced (service)
                        //   OAuth OBO + UC row/mask on   -> 🔐 UC-enforced (per-user)
                        // Anything else falls back to Scope-only so the badge
                        // never overpromises.
                        const s = props.settings;
                        const ucAny = s.ucRowFiltersEnforced || s.ucColumnMasksEnforced;
                        const obo = s.authMode === "oauthObo";
                        let icon = "🛡";
                        let label = "Scope-only";
                        let tooltip = "🛡 Genie answers respect your active report filters (page filters, slicers, and cross-filters).\n\nGenie does not apply row-level or column-level security rules — it uses a shared data connection. If your data has sensitivity restrictions, ask your report author to enable additional data governance settings.";
                        if (obo && ucAny) {
                            icon = "🔐";
                            label = "UC-enforced (per-user)";
                            tooltip = "🔐 Genie answers are personalised to you — only data you are permitted to see will be included in any analysis or summary.\n\nYour active report filters also apply.";
                        } else if (ucAny) {
                            icon = "🔒";
                            label = "UC-enforced (service)";
                            tooltip = "🔒 Genie answers are governed — data access rules set by your organisation are applied before any analysis is shown.\n\nYour active report filters also apply.";
                        }
                        return (
                            <button
                                type="button"
                                className="gn-security-badge"
                                title={tooltip}
                                aria-label={`Data access — ${label}. Click for details.`}
                                onClick={() => setShowDevModal(true)}
                            >
                                <span aria-hidden="true">{icon}</span>
                                <span className="gn-security-badge-label">{label}</span>
                            </button>
                        );
                    })()}
                    <button
                        className="gn-info-btn"
                        title={"Genie for Power BI\n\nAsk business questions in plain language. Genie searches your organisation's data and returns answers, summaries, and insights.\n\nIf you see a connection error, contact your report author."}
                        aria-label="Help and connection info"
                        onClick={() => setShowDevModal(true)}
                    >
                        <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 1.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zm-.02 2.25a1 1 0 1 0 0 2 1 1 0 0 0 0-2zM7.25 7.5a.75.75 0 0 1 1.5 0v3.75a.75.75 0 0 1-1.5 0V7.5z"/></svg>
                    </button>
                    {(() => {
                        const status = computeConnectionStatus(
                            props.settings,
                            props.configIssues,
                            props.configWarnings
                        );
                        return (
                            <button
                                type="button"
                                className={`gn-status gn-status--${status.level}`}
                                title={status.tooltip}
                                aria-label={`Connection status: ${status.label} — ${status.modeLabel}. Click for diagnostics.`}
                                onClick={() => setShowDevModal(true)}
                            >
                                <span className="gn-status-dot" aria-hidden="true" />
                                <span className="gn-status-label">{status.label}</span>
                                <span className="gn-status-mode">{status.modeLabel}</span>
                            </button>
                        );
                    })()}
                </div>
            </div>

            {activeTab === "insights" && (
                <div className="gn-insights-pane" ref={activeTab === "insights" ? chatRef : undefined}>
                    {/* Copilot-style suggested prompt chips — always visible when the
                        connection is ready. Clicking a chip re-runs the narrative
                        with the chip's prompt as the override. */}
                    {isConfigured && (
                        <div className="gn-insights-toolbar" role="toolbar" aria-label="AI Insights controls">
                            <div className="gn-insights-suggestions">
                                <span className="gn-insights-suggestions-label">Adjust summary:</span>
                                {INSIGHTS_PROMPT_SUGGESTIONS.map(sug => (
                                    <button
                                        key={sug.id}
                                        type="button"
                                        className={`gn-pill gn-pill--compact${insightsActivePromptId === sug.id ? " gn-pill--active" : ""}`}
                                        disabled={insightsBusy}
                                        title={sug.prompt}
                                        onClick={() => {
                                            setInsightsActivePromptId(sug.id);
                                            setInsightsCustomPrompt("");
                                            runInsights(sug.prompt);
                                        }}
                                    >
                                        {sug.label}
                                    </button>
                                ))}
                            </div>
                            <div className="gn-insights-meta">
                                {insightsGeneratedAt && (
                                    <span
                                        className="gn-insights-timestamp"
                                        title={new Date(insightsGeneratedAt).toLocaleString()}
                                    >
                                        Generated {formatRelativeTime(insightsGeneratedAt, nowTick)}
                                    </span>
                                )}
                                <button
                                    type="button"
                                    className="gn-pill gn-pill--compact"
                                    disabled={insightsBusy || !insightsResult || insightsResult.status !== "COMPLETED"}
                                    title="Copy the narrative text to the clipboard"
                                    onClick={() => {
                                        if (insightsResult?.content) {
                                            void copyText(insightsResult.content);
                                            logSession("INFO", "AI Insights copied to clipboard.");
                                        }
                                    }}
                                >
                                    📋 Copy
                                </button>
                                <button
                                    type="button"
                                    className="gn-pill gn-pill--compact"
                                    disabled={insightsBusy}
                                    title="Re-run the narrative with the current filters"
                                    onClick={() => {
                                        setInsightsActivePromptId(null);
                                        setInsightsCustomPrompt("");
                                        runInsights();
                                    }}
                                >
                                    ↻ Refresh
                                </button>
                            </div>
                        </div>
                    )}
                    {!insightsResult ? (
                        <div className="gn-insights-placeholder">
                            <span className="gn-insights-icon">✨</span>
                            <h3>AI Insights</h3>
                            <p>{isConfigured ? "Generating insights..." : "Connect to Databricks to generate AI Insights."}</p>
                        </div>
                    ) : insightsResult.status === "RUNNING" && !(insightsResult.content || "").trim() ? (
                        // Full-screen loader ONLY when we have zero content yet
                        // (i.e. stage 1 hasn't returned). Once stage 1 content
                        // arrives we fall through to the completed branch which
                        // renders real sections + skeleton cards for pending
                        // later stages.
                        <div className="gn-insights-loading">
                            <span className="gn-insights-icon">✨</span>
                            <h3>Generating AI Insights{insightsElapsed > 0 ? ` — ${insightsElapsed}s` : ""}</h3>
                            <div className="gn-msg-body gn-msg-loading">
                                <div className="gn-loading-header">
                                    <span className="gn-spinner" />
                                    <span className="gn-loading-status">
                                        {insightsResult?.currentStatus || "Connecting to Genie…"}
                                    </span>
                                </div>
                            </div>
                        </div>
                    ) : insightsResult.status === "FAILED" ? (
                        <div className="gn-insights-placeholder">
                            <span className="gn-insights-icon">⚠️</span>
                            <h3>Insights Unavailable</h3>
                            <p>{insightsResult.content}</p>
                            <button className="gn-pill" onClick={() => { insightsFiredRef.current = false; setInsightsResult(null); }}>Retry</button>
                        </div>
                    ) : (
                        <div className="gn-insights-content">
                            <div className="gn-msg gn-msg--assistant">
                                <div className="gn-bubble">
                                    <div className="gn-msg-header">
                                        <span className="gn-msg-avatar">G</span>
                                        <span className="gn-msg-sender">Genie</span>
                                        <span className="gn-msg-time">just now</span>
                                        <span className="gn-ai-badge">AI-generated</span>
                                        {canShowSql && insightsResult.sqlQuery && (
                                            <button
                                                type="button"
                                                className="gn-pill gn-pill--compact gn-insights-sql-toggle"
                                                title="Toggle the SQL query used to generate this snapshot"
                                                onClick={() => setInsightsResult(prev => prev ? {
                                                    ...prev,
                                                    viewMode: prev.viewMode === "sql" ? "narrative" : "sql"
                                                } : prev)}
                                            >
                                                {insightsResult.viewMode === "sql" ? "← Back" : "View SQL"}
                                            </button>
                                        )}
                                    </div>
                                    {insightsResult.viewMode === "sql" && insightsResult.sqlQuery ? (
                                        <pre className="gn-code" dangerouslySetInnerHTML={{ __html: highlightSql(insightsResult.sqlQuery) }} />
                                    ) : (
                                        <>
                                            {renderInsightsSections(insightsResult.content || "")}
                                            {/* Progressive skeleton / error cards for stages that
                                                haven't completed yet. One card per pending/running/
                                                error stage, titled from pendingStageTitles so the
                                                skeleton matches the prompt structure. */}
                                            {stageStatuses.map((status, i) => {
                                                const title = pendingStageTitles[i] ?? `STAGE ${i + 1}`;
                                                if (status === "running" || status === "pending") {
                                                    return <React.Fragment key={`sk-${i}`}>{renderStageSkeleton(title)}</React.Fragment>;
                                                }
                                                if (status === "error") {
                                                    return <React.Fragment key={`se-${i}`}>{renderStageError(title)}</React.Fragment>;
                                                }
                                                return null;
                                            })}
                                        </>
                                    )}
                                </div>
                            </div>
                            <div className="gn-insights-actions">
                                <button className="gn-pill" onClick={() => setActiveTab("chat")}>
                                    💬 Ask a follow-up
                                </button>
                            </div>
                            {/* Copilot-style custom prompt compose box. Sends a free-form
                                instruction as the new insights prompt, letting the user
                                tune tone or focus without leaving the Insights tab. */}
                            {isConfigured && (
                                <form
                                    className="gn-insights-compose"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        const trimmed = insightsCustomPrompt.trim();
                                        if (!trimmed || insightsBusy) return;
                                        setInsightsActivePromptId(null);
                                        runInsights(trimmed);
                                    }}
                                >
                                    <input
                                        type="text"
                                        className="gn-insights-compose-input"
                                        placeholder="Adjust the summary with your own instructions…"
                                        value={insightsCustomPrompt}
                                        onChange={(e) => setInsightsCustomPrompt(e.target.value)}
                                        disabled={insightsBusy}
                                        aria-label="Custom summary prompt"
                                    />
                                    <button
                                        type="submit"
                                        className="gn-pill gn-pill--primary"
                                        disabled={insightsBusy || !insightsCustomPrompt.trim()}
                                    >
                                        Apply
                                    </button>
                                </form>
                            )}
                        </div>
                    )}
                </div>
            )}

            {activeTab === "chat" && (
                <>
                    <div className="gn-chat-area" ref={activeTab === "chat" ? chatRef : undefined}>
                        {messages.length === 0 ? (
                            <WelcomeSection
                                home={home}
                                roleMode={roleMode}
                                isConfigured={isConfigured}
                                busy={busy}
                                area={area}
                                setArea={setArea}
                                latestActions={latestActions}
                                onRunArea={() => void runAssistant(AREA_PROMPTS[area], mapAreaToIntent(area))}
                                onAction={handleSuggestedAction}
                            />
                        ) : (
                            messages.map(message => (
                                <MessageCard
                                    key={message.id}
                                    canShowSql={canShowSql}
                                    canShowTrace={canShowTrace}
                                    message={message}
                                    settings={props.settings}
                                    onFeedback={handleFeedback}
                                    setMessages={setMessages}
                                    submit={(input, intent) => void runAssistant(input, intent)}
                                />
                            ))
                        )}

                        {messages.length > 0 && (
                            <div className="gn-suggestions">
                                <span className="gn-suggestions-label">Try asking</span>
                                <div className="gn-suggestion-pills">
                                    {latestActions.slice(0, 3).map(action => (
                                        <button
                                            key={action.id}
                                            className="gn-pill"
                                            disabled={!isConfigured || busy}
                                            onClick={() => handleSuggestedAction(action)}
                                        >
                                            {action.label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}

                        {props.settings.showGuidedFilters && guidedFilters.length > 0 && (
                            <div className="gn-filters-section">
                                <button className="gn-filters-toggle" onClick={() => setShowFilters(prev => !prev)}>
                                    <span className={`gn-filters-chevron${showFilters ? " gn-filters-chevron--open" : ""}`}>▸</span>
                                    Filters
                                </button>
                                {showFilters && (
                                    <div className="gn-filters">
                                        {guidedFilters.map(filter => (
                                            <select
                                                key={filter.key}
                                                className="gn-filter-select"
                                                value={selectedFilters[filter.key] ?? ALL_FILTER_VALUE}
                                                onChange={event => handleFilterChange(filter, event.target.value)}
                                            >
                                                <option value={ALL_FILTER_VALUE}>{filter.displayName}: All</option>
                                                {filter.values.map(value => (
                                                    <option key={value} value={value}>{value}</option>
                                                ))}
                                            </select>
                                        ))}
                                        <button className="gn-filter-clear" onClick={clearFilters}>Clear</button>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    <div className="gn-compose">
                        <div className="gn-compose-input-wrap" title="Enter to send · Shift+Enter for new line">
                            <textarea
                                className="gn-input"
                                value={question}
                                onChange={event => setQuestion(event.target.value)}
                                onKeyDown={event => {
                                    if (event.key === "Enter" && !event.shiftKey) {
                                        event.preventDefault();
                                        if (question.trim() && isConfigured && !busy) {
                                            void runAssistant(question, mapAreaToIntent(area));
                                        }
                                    }
                                }}
                                placeholder="Ask a question about your data..."
                                rows={1}
                            />
                            <button
                                className="gn-send"
                                disabled={busy || !question.trim() || !isConfigured}
                                onClick={() => void runAssistant(question, mapAreaToIntent(area))}
                                aria-label="Send"
                            >
                                ↑
                            </button>
                        </div>
                    </div>
                </>
            )}

            {showDevModal && (
                <div className="gn-modal-overlay" onClick={() => setShowDevModal(false)}>
                    <div className="gn-modal" onClick={e => e.stopPropagation()}>
                        <div className="gn-modal-header">
                            <span className="gn-modal-title">Developer Tools</span>
                            <button className="gn-modal-close" onClick={() => setShowDevModal(false)}>✕</button>
                        </div>
                        <div className="gn-dev-bar-buttons">
                            <button
                                className={`gn-dev-btn${devPanel === "diagnostics" ? " gn-dev-btn--active" : ""}`}
                                onClick={() => setDevPanel(prev => prev === "diagnostics" ? "" : "diagnostics")}
                            >
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 12.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11zM7.25 5h1.5v1.5h-1.5V5zm0 3h1.5v3h-1.5V8z"/></svg>
                                Diagnostics
                            </button>
                            <button
                                className={`gn-dev-btn${devPanel === "session" ? " gn-dev-btn--active" : ""}`}
                                onClick={() => setDevPanel(prev => prev === "session" ? "" : "session")}
                            >
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2 2h12v1H2V2zm0 3h12v1H2V5zm0 3h9v1H2V8zm0 3h10v1H2v-1z"/></svg>
                                Session Log ({sessionLogRef.current.length})
                            </button>
                        </div>
                        <div className="gn-modal-body">
                            {devPanel === "diagnostics" && (
                                <pre className="gn-dev-pre">{promptContextPreview}</pre>
                            )}
                            {devPanel === "session" && (
                                <>
                                    <div className="gn-dev-panel-actions">
                                        <button className="gn-copy-log" onClick={copySessionLog}>Copy</button>
                                    </div>
                                    <pre className="gn-dev-pre">{sessionLogRef.current.join("\n") || "No entries yet."}</pre>
                                </>
                            )}
                            {!devPanel && <p className="gn-modal-hint">Select Diagnostics or Session Log above.</p>}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

function WelcomeSection(props: {
    home: AssistantHomePayload;
    roleMode: UserMode;
    isConfigured: boolean;
    busy: boolean;
    area: GuidedArea;
    setArea: (area: GuidedArea) => void;
    latestActions: AssistantAction[];
    onRunArea: () => void;
    onAction: (action: AssistantAction) => void;
}) {
    return (
        <div className="gn-welcome">
            <div className="gn-welcome-icon"><svg aria-hidden="true" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3 3h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-4l-3 3v-3H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="#fff"/><path d="M10 5l.9 2.1L13 8l-2.1.9L10 11l-.9-2.1L7 8l2.1-.9L10 5z" fill="currentColor"/></svg></div>
            <h3>Genie for Power BI</h3>
            <p>{getRoleSubtitle(props.roleMode)}</p>

            {props.home.snapshot.length > 0 && (
                <div className="gn-welcome-snapshot">
                    {props.home.snapshot.slice(0, 4).map(card => (
                        <div key={`${card.label}-${card.value}`} className="gn-snapshot-pill">
                            <span className="gn-snapshot-label">{card.label}</span>
                            <span className="gn-snapshot-value">{card.value}</span>
                        </div>
                    ))}
                </div>
            )}

            <div className="gn-welcome-section">
                <span className="gn-welcome-section-label">Quick start</span>
                <div className="gn-suggestion-pills" style={{ justifyContent: "center" }}>
                    {(["performance", "issue", "risk", "opportunity"] as GuidedArea[]).map(item => (
                        <button
                            key={item}
                            className={`gn-pill${props.area === item ? " gn-pill--active" : ""}`}
                            onClick={() => props.setArea(item)}
                        >
                            {titleCase(item)}
                        </button>
                    ))}
                </div>
                <div className="gn-suggestion-pills" style={{ justifyContent: "center" }}>
                    <button
                        className="gn-pill gn-pill--active"
                        disabled={!props.isConfigured || props.busy}
                        onClick={props.onRunArea}
                    >
                        Run {titleCase(props.area)} View
                    </button>
                </div>
            </div>

            <div className="gn-welcome-section">
                <span className="gn-welcome-section-label">Try asking</span>
                <div className="gn-suggestion-pills" style={{ justifyContent: "center" }}>
                    {props.latestActions.slice(0, 3).map(action => (
                        <button
                            key={action.id}
                            className="gn-pill"
                            disabled={!props.isConfigured || props.busy}
                            onClick={() => props.onAction(action)}
                        >
                            {action.label}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}

function MessageCard(props: {
    canShowSql: boolean;
    canShowTrace: boolean;
    message: ChatMessageViewModel;
    settings: GenieVisualSettings;
    onFeedback: (message: ChatMessageViewModel, rating: "up" | "down") => void;
    setMessages: React.Dispatch<React.SetStateAction<ChatMessageViewModel[]>>;
    submit: (input: string, intent: AssistantIntent) => void;
}) {
    const availableViews = getAvailableMessageViews(props.message, props.canShowSql, props.canShowTrace);
    const activeView = props.message.viewMode && availableViews.includes(props.message.viewMode)
        ? props.message.viewMode
        : availableViews[0];

    if (props.message.role === "user") {
        return (
            <div className="gn-msg gn-msg--user">
                <div className="gn-bubble">{props.message.content}</div>
            </div>
        );
    }

    if (props.message.role === "system") {
        return (
            <div className="gn-msg gn-msg--system">
                <div className="gn-bubble">{props.message.content || "Request failed."}</div>
            </div>
        );
    }

    return (
        <div className="gn-msg gn-msg--assistant">
            <div className="gn-bubble">
                <div className="gn-msg-header">
                    <span className="gn-msg-avatar">G</span>
                    <span className="gn-msg-sender">Genie</span>
                    <span className="gn-msg-time">just now</span>
                    <span className="gn-ai-badge">AI-generated</span>
                    {props.message.route?.routeLabel && (
                        <span className="gn-route-label">{props.message.route.routeLabel}</span>
                    )}
                </div>

                {renderMessageBody(props.message, activeView, availableViews, props.settings, viewId =>
                    props.setMessages(previous => previous.map(message =>
                        message.id === props.message.id ? { ...message, viewMode: viewId } : message
                    ))
                )}

                {props.message.suggestedActions?.length ? (
                    <div className="gn-actions">
                        {props.message.suggestedActions.slice(0, 4).map(action => (
                            <button
                                key={action.id}
                                className="gn-action-pill"
                                onClick={() => props.submit(action.prompt ?? action.label, action.intent ?? "summary")}
                            >
                                {action.label}<span className="gn-action-arrow">&nbsp;→</span>
                            </button>
                        ))}
                    </div>
                ) : null}

                {props.message.status === "COMPLETED" && (
                    <div className="gn-feedback">
                        <span className="gn-feedback-label">Helpful?</span>
                        <button
                            className={`gn-feedback-btn${props.message.feedback === "up" ? " gn-feedback-btn--active" : ""}`}
                            onClick={() => props.onFeedback(props.message, "up")}
                        >
                            👍
                        </button>
                        <button
                            className={`gn-feedback-btn${props.message.feedback === "down" ? " gn-feedback-btn--active" : ""}`}
                            onClick={() => props.onFeedback(props.message, "down")}
                        >
                            👎
                        </button>
                        <button className="gn-copy-btn" onClick={() => {
                            const v = activeView;
                            if (v === "sql" && props.message.sqlQuery) copyText(props.message.sqlQuery);
                            else if (v === "table" && props.message.queryResult) copyText(formatTableAsCsv(props.message.queryResult.columns, props.message.queryResult.rows));
                            else copyText(props.message.content ?? "");
                        }}>
                            ⎘ Copy answer
                        </button>
                    </div>
                )}

                {(props.message.route?.assistantProfile || props.message.route?.routedSpaceId) && (
                    <div className="gn-route-meta">
                        {props.message.route?.assistantProfile && <span>Profile: {props.message.route.assistantProfile}</span>}
                        {props.message.route?.routedSpaceId && <span>Space: {props.message.route.routedSpaceId}</span>}
                    </div>
                )}
            </div>
        </div>
    );
}

function renderMessageBody(
    message: ChatMessageViewModel,
    view: OutputMode,
    availableViews: OutputMode[],
    settings: GenieVisualSettings,
    onViewChange: (view: OutputMode) => void
) {
    if (message.status === "RUNNING") {
        const steps = message.statusSteps ?? [];
        const current = message.currentStatus ?? "Starting...";
        return (
            <div className="gn-msg-body gn-msg-loading">
                <div className="gn-loading-header">
                    <span className="gn-spinner" />
                    <span className="gn-loading-status">{current}</span>
                </div>
                {steps.length > 0 && (
                    <ul className="gn-loading-steps">
                        {steps.map((step, i) => (
                            <li key={i} className={i === steps.length - 1 ? "gn-step-active" : "gn-step-done"}>
                                <span className="gn-step-icon">{i === steps.length - 1 ? "●" : "✓"}</span>
                                {step}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        );
    }

    const hasData = Boolean(message.queryResult?.rows?.length);

    const toggles = availableViews.length > 1 ? (
        <div className="gn-chart-toggles" style={{ marginBottom: 8 }}>
            {availableViews.map(v => (
                <button
                    key={v}
                    className={`gn-toggle${view === v ? " gn-toggle--active" : ""}`}
                    onClick={() => onViewChange(v)}
                >
                    {titleCase(v)}
                </button>
            ))}
        </div>
    ) : null;

    if ((view === "chart" || view === "table") && message.queryResult) {
        return (
            <div className="gn-chart-wrap">
                {toggles}
                {view === "chart"
                    ? <GenieChart columns={message.queryResult.columns} rows={message.queryResult.rows} />
                    : <GenieTable columns={message.queryResult.columns} rows={message.queryResult.rows} />
                }
                <div className="gn-chart-meta">
                    <span>{message.queryResult.rows.length} row{message.queryResult.rows.length !== 1 ? "s" : ""} returned</span>
                    <div className="gn-export-btns">
                        <button className="gn-export-btn" onClick={() => copyText(formatTableAsCsv(message.queryResult!.columns, message.queryResult!.rows))}>Export data</button>
                    </div>
                </div>
            </div>
        );
    }

    if (view === "sql" && message.sqlQuery) {
        return (
            <>
                {toggles}
                <pre className="gn-code" dangerouslySetInnerHTML={{ __html: highlightSql(message.sqlQuery) }} />
            </>
        );
    }

    if (view === "trace" && message.trace?.length) {
        return (
            <>
                {toggles}
                <pre className="gn-code">{message.trace.join("\n")}</pre>
            </>
        );
    }

    return (
        <>
            {toggles}
            <div className="gn-msg-body">{renderNarrative(message.content || "No response returned.")}</div>
        </>
    );
}

function GenieTable(props: { columns: string[]; rows: any[][] }) {
    const rows = props.rows.slice(0, 25);
    const numericColumns = detectNumericColumns(props.columns, props.rows);
    return (
        <div className="gn-table-wrap">
            <div className="gn-table-container">
                <table className="gn-table">
                    <thead>
                        <tr>
                            {props.columns.map((column, ci) => (
                                <th key={column} className={numericColumns.has(ci) ? "gn-cell-numeric" : ""}>{column}</th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((row, rowIndex) => (
                            <tr key={`row-${rowIndex}`}>
                                {props.columns.map((column, columnIndex) => (
                                    <td key={`${column}-${rowIndex}`} className={numericColumns.has(columnIndex) ? "gn-cell-numeric" : ""}>
                                        {formatCell(row[columnIndex])}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {props.rows.length > rows.length && (
                <div className="gn-table-footer">Showing {rows.length} of {props.rows.length} rows.</div>
            )}
        </div>
    );
}

function GenieChart(props: { columns: string[]; rows: any[][] }) {
    const dataShape = useMemo(() => analyzeDataShape(props.columns, props.rows), [props.columns, props.rows]);
    const recommended = dataShape.recommended;
    const [chartType, setChartType] = useState<ChartKind>(recommended);

    // Reset chart type when recommendation changes (new query)
    useEffect(() => { setChartType(recommended); }, [recommended]);

    if (!dataShape.series.length && !dataShape.clustered.length) {
        return <div className="gn-msg-body">This result does not contain a chartable series. Switch to table or narrative view.</div>;
    }

    const series = dataShape.series;
    const clustered = dataShape.clustered;
    const chartRange = getChartRange(series.length ? series : clustered.flatMap(c => c.values.map(v => ({ label: v.name, value: v.value }))));

    return (
        <div className="gn-chart-container">
            <div className="gn-chart-type-bar">
                <select
                    className="gn-chart-type-select"
                    value={chartType}
                    onChange={e => setChartType(e.target.value as ChartKind)}
                >
                    {CHART_OPTIONS.map(opt => (
                        <option key={opt.value} value={opt.value} disabled={!opt.supported}>
                            {opt.label}{opt.value === recommended ? " ★" : ""}{!opt.supported ? " (coming soon)" : ""}
                        </option>
                    ))}
                </select>
            </div>
            {renderChartBody(chartType, series, clustered, chartRange, dataShape)}
        </div>
    );
}

function renderChartBody(
    chartType: ChartKind,
    series: ChartSeriesPoint[],
    clustered: ClusteredSeriesPoint[],
    chartRange: ChartRange,
    dataShape: DataShape
): React.ReactNode {
    const visibleSeries = series.slice(0, 12);

    if (chartType === "clustered-bar" && clustered.length > 0) {
        return <ClusteredBarChart clustered={clustered} />;
    }

    if (chartType === "donut" && visibleSeries.length > 0) {
        return <DonutChart series={visibleSeries} />;
    }

    if (chartType === "area" && visibleSeries.length > 0) {
        return <LineAreaChart series={visibleSeries} chartRange={chartRange} filled={true} />;
    }

    if (chartType === "line" && visibleSeries.length > 0) {
        return <LineAreaChart series={visibleSeries} chartRange={chartRange} filled={false} />;
    }

    // Default: bar
    return (
        <div className="gn-chart-bars">
            {visibleSeries.map(point => (
                <div key={point.label} className="gn-bar-row">
                    <div className="gn-bar-label">{point.label}</div>
                    <div className="gn-bar-track">
                        <div className="gn-bar-axis" style={{ left: `${chartRange.zeroRatio * 100}%` }} />
                        <div className="gn-bar-fill" style={buildBarStyle(point.value, chartRange)}>
                            <span className="gn-bar-fill-label">{formatNumber(point.value)}</span>
                        </div>
                    </div>
                    <div className="gn-bar-value">{formatNumber(point.value)}</div>
                </div>
            ))}
        </div>
    );
}

const CLUSTERED_COLORS = ["#4793f8", "#f97316", "#22c55e", "#ef4444", "#a855f7", "#eab308"];

function ClusteredBarChart(props: { clustered: ClusteredSeriesPoint[] }) {
    const allValues = props.clustered.flatMap(c => c.values.map(v => v.value));
    const maxVal = Math.max(...allValues, 0);
    const seriesNames = props.clustered[0]?.values.map(v => v.name) ?? [];

    return (
        <div className="gn-clustered-chart">
            <div className="gn-clustered-legend">
                {seriesNames.map((name, i) => (
                    <span key={name} className="gn-legend-item">
                        <span className="gn-legend-swatch" style={{ background: CLUSTERED_COLORS[i % CLUSTERED_COLORS.length] }} />
                        {name}
                    </span>
                ))}
            </div>
            <div className="gn-chart-bars">
                {props.clustered.map(group => (
                    <div key={group.label} className="gn-clustered-group">
                        <div className="gn-bar-label">{group.label}</div>
                        <div className="gn-clustered-bars">
                            {group.values.map((v, i) => {
                                const pct = maxVal > 0 ? (v.value / maxVal) * 100 : 0;
                                const isNarrow = pct < 15;
                                return (
                                    <div key={v.name} className="gn-clustered-bar-row" title={`${v.name}: ${formatNumber(v.value)}`}>
                                        <span className="gn-clustered-series-name">{v.name}</span>
                                        <div className="gn-clustered-track">
                                            <div
                                                className="gn-clustered-fill"
                                                style={{ width: `${pct}%`, background: CLUSTERED_COLORS[i % CLUSTERED_COLORS.length] }}
                                            >
                                                {!isNarrow && <span className="gn-bar-fill-label">{formatNumber(v.value)}</span>}
                                            </div>
                                        </div>
                                        {isNarrow && <span className="gn-bar-value">{formatNumber(v.value)}</span>}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}

function DonutChart(props: { series: ChartSeriesPoint[] }) {
    const total = props.series.reduce((sum, p) => sum + Math.abs(p.value), 0);
    const RADIUS = 60;
    const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
    let offset = 0;

    return (
        <div className="gn-donut-wrap">
            <svg viewBox="0 0 180 180" width="180" height="180" aria-hidden="true">
                {props.series.map((point, i) => {
                    const pct = total > 0 ? Math.abs(point.value) / total : 0;
                    const dash = pct * CIRCUMFERENCE;
                    const gap = CIRCUMFERENCE - dash;
                    const currentOffset = offset;
                    offset += dash;
                    return (
                        <circle
                            key={point.label}
                            cx="90" cy="90" r={RADIUS}
                            fill="none"
                            stroke={CLUSTERED_COLORS[i % CLUSTERED_COLORS.length]}
                            strokeWidth="24"
                            strokeDasharray={`${dash} ${gap}`}
                            strokeDashoffset={-currentOffset}
                            transform="rotate(-90 90 90)"
                        />
                    );
                })}
                <text x="90" y="90" textAnchor="middle" dominantBaseline="middle" className="gn-donut-total">
                    {formatNumber(total)}
                </text>
            </svg>
            <div className="gn-donut-legend">
                {props.series.map((point, i) => (
                    <span key={point.label} className="gn-legend-item">
                        <span className="gn-legend-swatch" style={{ background: CLUSTERED_COLORS[i % CLUSTERED_COLORS.length] }} />
                        {point.label}: {formatNumber(point.value)}
                    </span>
                ))}
            </div>
        </div>
    );
}

function LineAreaChart(props: { series: ChartSeriesPoint[]; chartRange: ChartRange; filled: boolean }) {
    const { series, chartRange, filled } = props;
    const count = series.length;
    const LEFT = 60, TOP = 20, BOTTOM = 160, LABEL_ZONE = 50;
    // Scale width to fit points — min 420, grows with data count
    const WIDTH = Math.max(420, LEFT + count * 28 + 20);
    const RIGHT = WIDTH - 20;
    const HEIGHT = BOTTOM + LABEL_ZONE;
    const xStep = (RIGHT - LEFT) / Math.max(count - 1, 1);

    const [hover, setHover] = React.useState<{ x: number; y: number; text: string } | null>(null);

    const linePoints = series.map((p, i) => {
        const x = LEFT + (i * xStep);
        const y = chartRange.range === 0 ? 90 : BOTTOM - (((p.value - chartRange.minValue) / chartRange.range) * (BOTTOM - TOP));
        return `${x},${y}`;
    }).join(" ");

    const yTicks = getYAxisTicks(chartRange);
    const zeroY = chartRange.range === 0 ? BOTTOM : BOTTOM - (((0 - chartRange.minValue) / chartRange.range) * (BOTTOM - TOP));

    const areaPoints = filled
        ? `${linePoints} ${LEFT + ((count - 1) * xStep)},${zeroY} ${LEFT},${zeroY}`
        : "";

    // Thin x-axis labels when too dense — show every Nth label
    const labelStep = count <= 12 ? 1 : count <= 24 ? 2 : Math.ceil(count / 12);

    // Build tooltip string from tooltipParts
    const tooltipText = (point: ChartSeriesPoint): string => {
        if (point.tooltipParts?.length) {
            return point.tooltipParts.map(p => `${p.col}: ${p.val}`).join("\n");
        }
        return `${point.label}: ${formatNumber(point.value)}`;
    };

    return (
        <><svg className="gn-line-chart" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img">
            {yTicks.map((tick, i) => {
                const y = chartRange.range === 0 ? 90 : BOTTOM - (((tick - chartRange.minValue) / chartRange.range) * (BOTTOM - TOP));
                return (
                    <g key={`yt-${i}`}>
                        <line x1={LEFT} x2={RIGHT} y1={y} y2={y} className="gn-line-chart-axis" />
                        <text x={LEFT - 6} y={y + 4} className="gn-axis-label" textAnchor="end">{formatNumber(tick)}</text>
                    </g>
                );
            })}
            {series.map((point, i) => {
                if (i % labelStep !== 0) return null;
                const x = LEFT + (i * xStep);
                const lbl = point.label;
                const display = lbl.length > 14 ? lbl.slice(0, 12) + "\u2026" : lbl;
                return (
                    <text key={`xl-${i}`} x={x} y={BOTTOM + 12} className="gn-axis-label" textAnchor="end"
                        transform={`rotate(-35 ${x} ${BOTTOM + 12})`}>
                        {display}
                    </text>
                );
            })}
            {filled && <polygon fill="currentColor" opacity="0.15" points={areaPoints} />}
            <polyline fill="none" stroke="currentColor" strokeWidth="2.5" points={linePoints} />
            {series.map((point, i) => {
                const x = LEFT + (i * xStep);
                const y = chartRange.range === 0 ? 90 : BOTTOM - (((point.value - chartRange.minValue) / chartRange.range) * (BOTTOM - TOP));
                return (
                    <circle key={`dot-${i}`} cx={x} cy={y} r="5" className="gn-chart-dot"
                        onMouseEnter={(e) => {
                            const svg = (e.target as SVGElement).closest('svg');
                            const rect = svg?.getBoundingClientRect();
                            if (rect) {
                                const scaleX = rect.width / WIDTH;
                                const scaleY = rect.height / HEIGHT;
                                setHover({ x: x * scaleX + rect.left, y: y * scaleY + rect.top, text: tooltipText(point) });
                            }
                        }}
                        onMouseLeave={() => setHover(null)}
                    />
                );
            })}
        </svg>
        {hover && (
            <div className="gn-chart-tooltip" style={{ left: hover.x, top: hover.y }}>
                {hover.text.split("\n").map((line, i) => <div key={i}>{line}</div>)}
            </div>
        )}
    </> );
}

function renderNarrative(text: string): React.ReactNode {
    const lines = text.split("\n");
    const elements: React.ReactNode[] = [];
    let listItems: React.ReactNode[] = [];

    const flushList = () => {
        if (listItems.length > 0) {
            elements.push(<ul key={`ul-${elements.length}`} className="gn-narrative-list">{listItems}</ul>);
            listItems = [];
        }
    };

    lines.forEach((line, li) => {
        const trimmed = line.trim();
        if (!trimmed) {
            flushList();
            return;
        }

        // Bullet list item
        if (/^[-*•]\s+/.test(trimmed)) {
            listItems.push(<li key={`li-${li}`}>{inlineFormat(trimmed.replace(/^[-*•]\s+/, ""))}</li>);
            return;
        }

        flushList();
        elements.push(<p key={`p-${li}`} className="gn-narrative-p">{inlineFormat(trimmed)}</p>);
    });

    flushList();
    return <>{elements}</>;
}

function TrendPyramid(props: { direction: "up" | "down" }) {
    const isUp = props.direction === "up";
    return (
        <svg className="gn-trend-icon" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
            <path d={isUp ? "M6 1 L11 11 L1 11 Z" : "M6 11 L1 1 L11 1 Z"} />
        </svg>
    );
}

function inlineFormat(text: string): React.ReactNode {
    // Process trend indicators (bold-safe), standalone signed %, and bold (**text**)
    // Trend patterns come FIRST so **number** trend-word matches before generic bold.
    const TREND = "increased|increases|increase|decreased|decreases|decrease|growth|declined|declines|decline|dropped|drops|drop|rises|risen|rise|rose|up|down|higher|lower|gained|gains|gain|loss|grew|fallen|fell|reduced|improved|stagnation|rebounded|rebound";
    const POS_RE = /^(increased?|increases?|growth|rises?|risen|rose|up|higher|gained?|gains?|grew|improved|rebounded?)$/i;
    const inlineRegex = new RegExp(
        // G1,G2: [**]number[**] trend-word
        `\\*{0,2}([+-]?\\d[\\d,.]*%?)\\*{0,2}\\s+(${TREND})\\b` +
        // G3,G4: trend-word of/by [**]number[**]
        `|(${TREND})\\s+(?:of|by)\\s+\\*{0,2}([+-]?\\d[\\d,.]*%?)\\*{0,2}` +
        // G5: standalone signed percentage (possibly bold)
        `|\\*{0,2}([+-]\\d[\\d,.]*%)\\*{0,2}` +
        // G6: generic bold (fallback)
        `|\\*\\*(.+?)\\*\\*`,
        "gi"
    );
    const parts: React.ReactNode[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = inlineRegex.exec(text)) !== null) {
        if (match.index > lastIndex) {
            parts.push(text.slice(lastIndex, match.index));
        }

        if (match[2] !== undefined) {
            // number + trend word (e.g. **-5.35%** drop)
            const dir = POS_RE.test(match[2]) ? "up" : "down";
            const cls = `gn-trend-pill gn-trend-${dir}`;
            parts.push(<span key={match.index} className={cls}><TrendPyramid direction={dir} />{match[1]} {match[2]}</span>);
        } else if (match[4] !== undefined) {
            // trend word of/by number (e.g. increased by **7,916.78**)
            const dir = POS_RE.test(match[3]) ? "up" : "down";
            const cls = `gn-trend-pill gn-trend-${dir}`;
            const display = match[0].replace(/\*\*/g, "");
            parts.push(<span key={match.index} className={cls}><TrendPyramid direction={dir} />{display}</span>);
        } else if (match[5] !== undefined) {
            // standalone signed percentage (+33.42% or -0.22%)
            const dir = match[5].startsWith("+") ? "up" : "down";
            const cls = `gn-trend-pill gn-trend-${dir}`;
            parts.push(<span key={match.index} className={cls}><TrendPyramid direction={dir} />{match[5]}</span>);
        } else if (match[6] !== undefined) {
            // generic bold
            parts.push(<strong key={match.index}>{match[6]}</strong>);
        }

        lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
        parts.push(text.slice(lastIndex));
    }

    return parts.length > 0 ? <>{parts}</> : text;
}

/**
 * Renders the AI Insights narrative as a sequence of independent cards,
 * one per `## Heading` section. Each card fades in with a staggered delay
 * so the user perceives progressive loading even though all sections come
 * from a single Genie call. Pipe tables (`| a | b |`) are rendered as
 * proper HTML tables rather than raw pipe characters.
 *
 * Kept deliberately in this file (not visualHelpers) because it couples
 * to renderNarrative / inlineFormat which live here.
 */
function renderStageSkeleton(title: string): React.ReactNode {
    return (
        <section key={`skeleton-${title}`} className="gn-insights-section gn-insights-section--skeleton" aria-busy="true" aria-label={`${title} loading`}>
            <h3 className="gn-insights-section-title">
                {title}
                <span className="gn-insights-skeleton-dot" />
            </h3>
            <div className="gn-insights-skeleton-lines">
                <span className="gn-insights-skeleton-line" style={{ width: "92%" }} />
                <span className="gn-insights-skeleton-line" style={{ width: "78%" }} />
                <span className="gn-insights-skeleton-line" style={{ width: "85%" }} />
            </div>
        </section>
    );
}

function renderStageError(title: string): React.ReactNode {
    return (
        <section key={`error-${title}`} className="gn-insights-section gn-insights-section--error" role="alert">
            <h3 className="gn-insights-section-title">{title}</h3>
            <p className="gn-insights-section-error">
                Couldn't load this section. Use ↻ Refresh to try again.
            </p>
        </section>
    );
}

function renderInsightsSections(content: string): React.ReactNode {
    const text = content.trim();
    if (!text) return <div className="gn-msg-body">{renderNarrative("No response returned.")}</div>;

    // Split on `## ` headings. If the response has no headings at all, fall
    // back to a single untitled card so the output still looks sectioned.
    const parts = text.split(/^##\s+/m);
    const sections: { title: string; body: string }[] = [];
    const preamble = parts.shift();
    if (preamble && preamble.trim()) {
        const preText = preamble.trim();
        // Genie sometimes responds to stage-1 with a clarifying question
        // instead of the requested headline. Drop pure clarifying questions
        // (text that ends with "?" and contains no newlines) so they don't
        // appear as a bare floating paragraph above the section cards.
        const isClarifying = preText.endsWith("?") && !preText.includes("\n");
        if (!isClarifying) {
            // Treat substantial preamble as a HEADLINE card so it gets the
            // same visual treatment as a proper ## section.
            sections.push({ title: "HEADLINE", body: preText });
        }
    }
    for (const chunk of parts) {
        const nl = chunk.indexOf("\n");
        const title = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
        const body = nl === -1 ? "" : chunk.slice(nl + 1).trim();
        sections.push({ title, body });
    }

    return (
        <div className="gn-insights-sections">
            {sections.map((s, i) => (
                <section
                    key={`sec-${i}`}
                    className="gn-insights-section"
                    style={{ animationDelay: `${i * 140}ms` }}
                >
                    {s.title && <h3 className="gn-insights-section-title">{s.title}</h3>}
                    <div className="gn-insights-section-body">{renderSectionBody(s.body)}</div>
                </section>
            ))}
        </div>
    );
}

/**
 * Section body renderer. Detects pipe tables (2+ consecutive rows starting
 * and ending with `|`, with a `|---|---|` separator on line 2) and renders
 * them as proper tables. Everything else falls back to renderNarrative.
 */
function renderSectionBody(body: string): React.ReactNode {
    if (!body) return null;
    const lines = body.split("\n");
    const blocks: React.ReactNode[] = [];
    let buffer: string[] = [];
    let i = 0;

    const flushParagraph = () => {
        if (buffer.length > 0) {
            blocks.push(
                <div key={`p-${blocks.length}`} className="gn-msg-body">
                    {renderNarrative(buffer.join("\n"))}
                </div>
            );
            buffer = [];
        }
    };

    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        const isTableStart =
            /^\|.*\|$/.test(trimmed) &&
            i + 1 < lines.length &&
            /^\|[\s:|-]+\|$/.test(lines[i + 1].trim());

        if (isTableStart) {
            flushParagraph();
            const header = trimmed.slice(1, -1).split("|").map(c => c.trim());
            i += 2; // skip header + separator
            const rows: string[][] = [];
            while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
                rows.push(lines[i].trim().slice(1, -1).split("|").map(c => c.trim()));
                i += 1;
            }
            // Identify the Status column (if any) so we can render status chips
            // instead of raw emoji / keyword cells. Fall back to plain inline
            // format for every other column.
            const statusColIdx = header.findIndex(h => /^status$/i.test(h.trim()));
            blocks.push(
                <table key={`t-${blocks.length}`} className="gn-insights-table">
                    <thead>
                        <tr>{header.map((h, hi) => <th key={hi}>{inlineFormat(h)}</th>)}</tr>
                    </thead>
                    <tbody>
                        {rows.map((r, ri) => (
                            <tr key={ri}>
                                {r.map((c, ci) => (
                                    <td key={ci}>
                                        {ci === statusColIdx ? renderStatusChip(c) : inlineFormat(c)}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            );
            continue;
        }

        buffer.push(line);
        i += 1;
    }
    flushParagraph();
    return <>{blocks}</>;
}

/**
 * Maps a free-text Status cell ("on track", "🟢 Good", "AT RISK", "critical")
 * to a coloured chip. Unrecognised text falls back to a neutral chip so the
 * column still looks consistent.
 */
function renderStatusChip(raw: string): React.ReactNode {
    const clean = raw.replace(/[*`]/g, "").trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();

    let tone: "good" | "warn" | "bad" | "neutral" = "neutral";
    if (
        /🟢|✅|✔|green/.test(clean) ||
        /\b(on[-\s]?track|good|healthy|positive|strong|improving|up)\b/.test(lower)
    ) {
        tone = "good";
    } else if (
        /🟡|⚠|amber|yellow/.test(clean) ||
        /\b(at[-\s]?risk|watch|caution|flat|stable|neutral)\b/.test(lower)
    ) {
        tone = "warn";
    } else if (
        /🔴|❌|✖|red/.test(clean) ||
        /\b(off[-\s]?track|bad|critical|declining|weak|down|alert|breach)\b/.test(lower)
    ) {
        tone = "bad";
    }

    // Strip the colour emoji from the display text — the chip colour carries
    // that signal already, and leaving it in makes the chip look noisy.
    const display = clean.replace(/[🟢🟡🔴✅❌✔✖⚠]/g, "").trim() || clean;
    return <span className={`gn-status-chip gn-status-chip--${tone}`}>{display}</span>;
}
