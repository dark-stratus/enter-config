#!/usr/bin/env node

import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { parseLink, buildOutbound } from "./link-runtime.mjs";
import { runGlobalpingStrictFallback } from "./lte-globalping-gate.mjs";
import {
    FEATURED_COUNTRIES,
    FALLBACK_ONLY_COUNTRIES,
    REGULAR_COUNTRY_RANK,
    MAX_SERVERS_PER_REGULAR_COUNTRY,
    calculateFeaturedTargetCounts,
    isAllowedRegularCountry,
} from "./pool-policy.mjs";

import {
    countryFromText,
    flagForCountry,
    normalizeCountryName,
} from "./country-catalog.mjs";
import {
    CHECKER_POLICY,
    getCheckHostQuorum,
    selectPublishedCheckHostNodes,
    getPrimaryCheckerEvidence,
} from "./checker-policy.mjs";
import { pruneRussiaGateState } from "./russia-gate-state.mjs";

const SOURCE_REGISTRY = {
    15: "igareck/vpn-configs-for-russia — BLACK_VLESS_RUS_mobile.txt (TOP mobile VLESS)",
    16: "Baarcuda/vpn-configs — top100.txt (Top 100 fastest configs)",
    17: "mehrtat/vless-collector — sub.txt (xray-tested VLESS collector)",
    18: "morpheusadam/v2ray-config — subs/bundles/best.txt (measured best bundle)",
    21: "igareck/vpn-configs-for-russia — Vless-Reality-White-Lists-Rus-Mobile.txt (whitelist)",
    22: "igareck/vpn-configs-for-russia — Vless-Reality-White-Lists-Rus-Mobile-2.txt (whitelist)",
    23: "igareck/vpn-configs-for-russia — WHITE-SNI-RU-all.txt (whitelist)",
    24: "igareck/vpn-configs-for-russia — WHITE-CIDR-RU-checked.txt (whitelist)",
    25: "igareck/vpn-configs-for-russia — WHITE-CIDR-RU-all.txt (whitelist)",
    26: "zieng2/wl — vless_universal.txt (whitelist)",
};

function formatSourceOrigin(url = "") {
    const raw = String(url || "").trim();
    if (!raw) return "—";

    try {
        const parsed = new URL(raw);
        const host = parsed.hostname.toLowerCase();
        let path = parsed.pathname.replace(/^\/+|\/+$/g, "");

        if (host === "raw.githubusercontent.com") {
            const parts = path.split("/").filter(Boolean);
            if (parts.length >= 4) {
                const owner = parts[0];
                const repo = parts[1];
                const file = parts.slice(3).join("/");
                const filename = file.split("/").pop() || file;
                return `${owner}/${repo} — ${filename}`;
            }
        }

        if (host === "github.com") {
            const parts = path.split("/").filter(Boolean);
            const rawIndex = parts.indexOf("raw");
            if (parts.length >= 4 && rawIndex >= 2) {
                const owner = parts[0];
                const repo = parts[1];
                const file = parts.slice(rawIndex + 2).join("/");
                const filename = file.split("/").pop() || file;
                return `${owner}/${repo} — ${filename}`;
            }
        }
    } catch {
        // Non-URL or unsupported URL formats are intentionally shown as "—".
    }

    return "—";
}



const ROOT =
    path.resolve(
        process.env.GITHUB_WORKSPACE ||
        process.cwd()
    );

const SERVICE_ENDPOINTS_FILE =
    path.join(ROOT, "config", "service-endpoints.json");

let serviceEndpoints = {};
try {
    serviceEndpoints = JSON.parse(
        await fs.readFile(SERVICE_ENDPOINTS_FILE, "utf8")
    );
} catch (error) {
    throw new Error(
        `Service endpoint configuration is unavailable: ${error?.message || error}`
    );
}

const SERVICE_BASE_URL =
    String(
        process.env.SERVICE_BASE_URL ||
        serviceEndpoints.serviceBaseUrl ||
        ""
    ).trim();

if (!SERVICE_BASE_URL) {
    throw new Error(
        "UPDATE connectivity URL is not configured in config/service-endpoints.json"
    );
}

try {
    new URL(SERVICE_BASE_URL);
} catch {
    throw new Error(
        `Invalid UPDATE connectivity URL: ${SERVICE_BASE_URL}`
    );
}

const LINKS_DIR =
    path.join(
        ROOT,
        "config",
        "links"
    );

const INDEX_FILE =
    path.join(
        LINKS_DIR,
        "index.json"
    );

const HEALTH_CANDIDATES_FILE =
    process.env.HEALTH_CANDIDATES_FILE ||
    path.join(ROOT, "config", "source-health-candidates.json");

const HEALTHCHECK_MODE =
    String(process.env.HEALTHCHECK_MODE || "health").trim().toLowerCase();

const RUSSIA_GATE_FILE =
    process.env.RUSSIA_GATE_FILE ||
    path.join(ROOT, "config", "source-russia-gate.json");

const RUSSIA_GATE_DIAGNOSTICS_FILE =
    process.env.RUSSIA_GATE_DIAGNOSTICS_FILE ||
    path.join(ROOT, "russia-gate-diagnostics.json");

const UPDATE_STATUS_FILE =
    path.join(ROOT, "config", "source-update-status.json");

const HEALTH_REPORT_FILE =
    path.join(ROOT, "config", "source-health-report.json");

const UPDATE_VPN_POOL_FILE =
    path.join(ROOT, "config", "source-update-pool.json");

const XRAY_BIN =
    process.env.XRAY_BIN ||
    path.join(
        ROOT,
        ".xray",
        "xray"
    );

const TCP_TIMEOUT_MS =
    2500;

const XRAY_START_TIMEOUT_MS =
    2500;

// LTE uses the production Xray binary, but follows the dedicated LTE test
// model: exact-link Xray validation with a bounded retry and a real-download
// fallback. Regular servers keep the original Xray settings below unchanged.
const LTE_XRAY_START_TIMEOUT_MS = Math.max(5000, Number(process.env.HEALTHCHECK_LTE_XRAY_START_TIMEOUT_MS) || 12000);
const LTE_XRAY_ATTEMPTS = Math.max(1, Math.min(3, Number(process.env.HEALTHCHECK_LTE_XRAY_ATTEMPTS) || 2));
const LTE_XRAY_RETRY_DELAY_MS = Math.max(250, Number(process.env.HEALTHCHECK_LTE_XRAY_RETRY_DELAY_MS) || 1200);
const LTE_XRAY_TARGET_URLS = String(
    process.env.HEALTHCHECK_LTE_XRAY_TARGET_URLS ||
    [
        "https://www.gstatic.com/generate_204",
        "https://www.cloudflare.com/cdn-cgi/trace"
    ].join(",")
)
    .split(/[\,\r\n;]+/)
    .map(value => value.trim())
    .filter(Boolean);
const LTE_XRAY_SPEED_FALLBACK_URL =
    process.env.HEALTHCHECK_LTE_XRAY_SPEED_URL ||
    "https://speed.cloudflare.com/__down?bytes=4194304";
const LTE_XRAY_SPEED_TIMEOUT_MS = Math.max(5000, Number(process.env.HEALTHCHECK_LTE_XRAY_SPEED_TIMEOUT_MS) || 9000);
const LTE_XRAY_SPEED_MIN_BYTES = Math.max(64 * 1024, Number(process.env.HEALTHCHECK_LTE_XRAY_SPEED_MIN_BYTES) || 256 * 1024);
const LTE_XRAY_SPEED_MIN_KBPS = Math.max(64, Number(process.env.HEALTHCHECK_LTE_XRAY_SPEED_MIN_KBPS) || 1024);

const REQUEST_TIMEOUT_MS =
    8000;

const REQUEST_RETRIES =
    2;

const CHECK_HOST_API_BASE =
    process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_API_BASE ||
    "https://check-host.net";
// Supported checker IDs. Runtime intersects this candidate set with the
// currently published /nodes/hosts inventory before running preflight. Four
// or five published nodes use a 3-vote quorum; smaller sets keep legacy rules.
const CHECK_HOST_RUSSIA_NODES = [...CHECKER_POLICY.candidateNodes];
let ACTIVE_CHECK_HOST_RUSSIA_NODES = [...CHECK_HOST_RUSSIA_NODES];
const CHECK_HOST_GATE_QUORUM = CHECKER_POLICY.defaultQuorum;
let ACTIVE_CHECK_HOST_GATE_QUORUM = CHECK_HOST_GATE_QUORUM;
const CHECK_HOST_TIMEOUT_MS = Math.max(5000, Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_TIMEOUT_MS) || 12000);
// Check-Host creation and result retrieval have very different latency profiles.
// A slow /check-result request must never occupy a worker for the full create timeout,
// otherwise a small pool of stuck result calls can collapse the coordinator throughput.
const CHECK_HOST_CREATE_TIMEOUT_MS = Math.max(
    4000,
    Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_CREATE_TIMEOUT_MS) || 8000
);
const CHECK_HOST_RESULT_TIMEOUT_MS = Math.max(
    1500,
    Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_RESULT_TIMEOUT_MS) || 2500
);
const CHECK_HOST_POLL_MS = Math.max(250, Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_POLL_MS) || 700);
const CHECK_HOST_MAX_POLL_MS = Math.max(CHECK_HOST_POLL_MS, Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_MAX_POLL_MS) || 5000);
const CHECK_HOST_GRACE_POLL_MS = Math.max(0, Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_GRACE_POLL_MS) || 1000);
// Give only unresolved provider jobs a dedicated final drain. Normal active windows
// remain bounded so a slow result cannot expand the Check-Host queue across all candidates.
const CHECK_HOST_COORDINATOR_FINAL_DRAIN_MS = Math.max(30000, Math.min(300000,
    Number(process.env.HEALTHCHECK_RUSSIA_COORDINATOR_FINAL_DRAIN_MS) || 180000
));
const CHECK_HOST_COORDINATOR_FINAL_POLL_MS = Math.max(750, Math.min(5000,
    Number(process.env.HEALTHCHECK_RUSSIA_COORDINATOR_FINAL_POLL_MS) || 1500
));
// Current Russian Check-Host node geography. These defaults are only metadata for
// deterministic pair selection; actual node health is derived from canary results.
const RUSSIA_CHECKER_LOCATION_DEFAULTS = {
    "ru1.node.check-host.net": { city: "Moscow", cityGroup: "moscow" },
    "ru2.node.check-host.net": { city: "Krasnodar", cityGroup: "south" },
    // Location is diagnostic-only; leave unknown until the provider publishes
    // a stable mapping for ru3 rather than guessing its geography.
    "ru3.node.check-host.net": { city: "Unknown", cityGroup: "other" },
    "ru4.node.check-host.net": { city: "Unknown", cityGroup: "other" },
    "ru5.node.check-host.net": { city: "Unknown", cityGroup: "other" },
};
const RUSSIA_GATE_CANARY_COUNT = Math.max(6, Math.min(12,
    Number(process.env.HEALTHCHECK_RUSSIA_CANARY_COUNT) || 8
));
const RUSSIA_GATE_CANARY_TIMEOUT_MS = Math.max(8000, Math.min(30000,
    Number(process.env.HEALTHCHECK_RUSSIA_CANARY_TIMEOUT_MS) || 18000
));
const RUSSIA_GATE_CANARY_POLL_MS = Math.max(750, Math.min(5000,
    Number(process.env.HEALTHCHECK_RUSSIA_CANARY_POLL_MS) || 1500
));
const RUSSIA_GATE_CANARY_MIN_RESOLVED = Math.max(4, Math.min(RUSSIA_GATE_CANARY_COUNT,
    Number(process.env.HEALTHCHECK_RUSSIA_CANARY_MIN_RESOLVED) || Math.ceil(RUSSIA_GATE_CANARY_COUNT * 0.75)
));
const RUSSIA_GATE_RECHECK_TIMEOUT_MS = Math.max(6000, Math.min(15000,
    Number(process.env.HEALTHCHECK_RUSSIA_RECHECK_TIMEOUT_MS) || 9000
));
const RUSSIA_GATE_RECHECK_GRACE_MS = Math.max(500, Math.min(5000,
    Number(process.env.HEALTHCHECK_RUSSIA_RECHECK_GRACE_MS) || 1500
));

// Check-Host is asynchronous: creating a request and fetching its result are
// separate API operations. Both operations share one global adaptive budget because
// the provider rate-limits the runner as a whole. A bounded worker pool prevents
// dozens of request_ids from competing for a tiny result-polling budget.
const CHECK_HOST_API_MIN_INTERVAL_MS = Math.max(
    100,
    Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_API_MIN_INTERVAL_MS) || 200
);
const CHECK_HOST_CREATE_MIN_INTERVAL_MS = Math.max(
    100,
    Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_CREATE_MIN_INTERVAL_MS) || CHECK_HOST_API_MIN_INTERVAL_MS
);
const CHECK_HOST_RESULT_MIN_INTERVAL_MS = Math.max(
    100,
    Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_RESULT_MIN_INTERVAL_MS) || CHECK_HOST_API_MIN_INTERVAL_MS
);


// Globalping is used only as a conditional Russia Gate fallback. Whitelist
// candidates never trigger a second measurement after exact-link Xray checks.
const GLOBALPING_API_BASE =
    process.env.HEALTHCHECK_GLOBALPING_API_BASE ||
    "https://api.globalping.io/v1";
const GLOBALPING_TOKEN = String(
    process.env.HEALTHCHECK_GLOBALPING_API_TOKEN ||
    process.env.GLOBALPING_API_TOKEN ||
    ""
).trim();
const GLOBALPING_RUSSIA_RESERVE_TESTS = Math.max(
    0,
    Number(process.env.HEALTHCHECK_GLOBALPING_RUSSIA_RESERVE_TESTS) || 20
);
const GLOBALPING_TIMEOUT_MS = Math.max(
    10000,
    Number(process.env.HEALTHCHECK_GLOBALPING_TIMEOUT_MS) || 30000
);
const GLOBALPING_POLL_MS = Math.max(500, Number(process.env.HEALTHCHECK_GLOBALPING_POLL_MS) || 700);
const GLOBALPING_MTR_TIMEOUT_SECONDS = Math.max(5, Math.min(20, Number(process.env.HEALTHCHECK_GLOBALPING_MTR_TIMEOUT_SECONDS) || 12));
const GLOBALPING_MIN_CREATE_INTERVAL_MS = Math.max(
    250,
    Number(process.env.HEALTHCHECK_GLOBALPING_MIN_CREATE_INTERVAL_MS) || 750
);

const RUSSIA_GATE_STATE_MAX_AGE_MS = Math.max(5 * 60 * 1000, Number(process.env.HEALTHCHECK_RUSSIA_GATE_STATE_MAX_AGE_MS) || 6 * 60 * 60 * 1000);
const RUSSIA_GATE_USE_CACHE =
    /^(1|true|yes)$/i.test(
        String(process.env.HEALTHCHECK_RUSSIA_GATE_USE_CACHE || "0").trim()
    );
// Bump whenever the gate semantics change so old cached verdicts cannot be
// reused after changing providers or reachability rules.
const RUSSIA_GATE_ALGORITHM_VERSION = Math.max(1, Number(process.env.HEALTHCHECK_RUSSIA_GATE_ALGORITHM_VERSION) || CHECKER_POLICY.algorithmVersion);
// Russia Gate is deliberately single-process. A per-shard limiter would create
// multiple independent API streams and can trigger Check-Host 429 responses.
const RUSSIA_GATE_SHARD_INDEX = 0;
const RUSSIA_GATE_SHARD_COUNT = 1;
const RUSSIA_GATE_SHARD_OUTPUT = "";
const RUSSIA_GATE_SHARD_MODE = false;
const CHECK_HOST_CONCURRENCY = Math.max(2, Math.min(12, Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_CONCURRENCY) || 6));
const CHECK_HOST_MAX_IN_FLIGHT = Math.max(2, Math.min(12, Number(process.env.HEALTHCHECK_RUSSIA_MAX_IN_FLIGHT) || CHECK_HOST_CONCURRENCY));

// Speed providers are called from many candidate workers. Keep their concurrency
// bounded globally, not per candidate, so 16 health workers cannot fan out into
// dozens of simultaneous upstream measurements and trigger provider throttling.
const SPEED_PROVIDER_GLOBAL_CONCURRENCY = Math.max(2, Math.min(20, Number(process.env.HEALTHCHECK_SPEED_PROVIDER_GLOBAL_CONCURRENCY) || 20));
const MLAB_LOCATE_CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.HEALTHCHECK_MLAB_LOCATE_CONCURRENCY) || 3));
const YANDEX_PROBE_CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.HEALTHCHECK_YANDEX_PROBE_CONCURRENCY) || 3));

const CONNECTION_TIME_MAX_MEDIAN_MS =
    Math.max(1000, Number(process.env.HEALTHCHECK_MAX_MEDIAN_CONNECTION_MS) || 3000);

const CONNECTION_TIME_MAX_SINGLE_MS =
    Math.max(2000, Number(process.env.HEALTHCHECK_MAX_SINGLE_CONNECTION_MS) || 5000);

// White-list nodes are a fallback for users who otherwise have no working
// internet path. Their connection-time gate is intentionally much more
// tolerant than the regular/faster pools. A slow but working white-list
// node is preferable to showing no usable fallback at all.
const WHITE_LIST_CONNECTION_TIME_MAX_MEDIAN_MS =
    Math.max(5000, Number(process.env.HEALTHCHECK_WHITELIST_MAX_MEDIAN_CONNECTION_MS) || 5000);

const WHITE_LIST_CONNECTION_TIME_MAX_SINGLE_MS =
    Math.max(8000, Number(process.env.HEALTHCHECK_WHITELIST_MAX_SINGLE_CONNECTION_MS) || 8000);

// Connectivity-only probes can report success even when real traffic is
// effectively unusable. Run a small real download through every candidate
// after the 3 HTTPS connectivity probes.
const INDEPENDENT_SPEED_PROVIDER_MIN_PASSES =
    Math.max(
        2,
        Math.min(3, Number(process.env.HEALTHCHECK_SPEED_MIN_PROVIDER_PASSES) || 2)
    );

const INDEPENDENT_SPEED_MIN_MEDIAN_KBPS =
    Math.max(
        1536,
        Number(process.env.HEALTHCHECK_SPEED_MIN_MEDIAN_KBPS) || 1536
    );

const INDEPENDENT_SPEED_TIMEOUT_MS =
    Math.max(
        5000,
        Number(process.env.HEALTHCHECK_SPEED_TIMEOUT_MS) || 9000
    );

const MLAB_LOCATE_TIMEOUT_MS =
    Math.max(
        3000,
        Number(process.env.HEALTHCHECK_MLAB_LOCATE_TIMEOUT_MS) || 6000
    );

const MLAB_LOCATE_URL =
    process.env.HEALTHCHECK_MLAB_LOCATE_URL ||
    "https://locate.measurementlab.net/v2/nearest/ndt/ndt7";

const YANDEX_PROBES_URL =
    process.env.HEALTHCHECK_YANDEX_PROBES_URL ||
    "https://yandex.ru/internet/api/v0/get-probes";

const YANDEX_PROBE_TIMEOUT_MS =
    Math.max(
        5000,
        Number(process.env.HEALTHCHECK_YANDEX_TIMEOUT_MS) || 7000
    );

const REQUIRED_SPEED_PROVIDER_IDS = new Set(
    String(
        process.env.HEALTHCHECK_REQUIRED_SPEED_PROVIDER_IDS ||
        ""
    )
        .split(/[,\r\n;]+/)
        .map(value => value.trim().toLowerCase())
        .filter(Boolean)
);

const INDEPENDENT_SPEED_PROVIDERS = [
    {
        id: "cloudflare",
        label: "Cloudflare",
        type: "curl",
        url:
            process.env.HEALTHCHECK_CLOUDFLARE_URL ||
            "https://speed.cloudflare.com/__down?bytes=4194304"
    },
    {
        id: "hetzner",
        label: "Hetzner",
        type: "curl-fallback",
        urls: [
            process.env.HEALTHCHECK_HETZNER_URL ||
                "https://fsn1-speed.hetzner.com/100MB.bin",
            process.env.HEALTHCHECK_HETZNER_FALLBACK_URL ||
                "https://nbg1-speed.hetzner.com/100MB.bin",
        ]
    },
    {
        id: "mlab",
        label: "M-Lab NDT7",
        type: "ndt7"
    },
    {
        id: "yandex",
        label: "Yandex Internetometer",
        type: "yandex"
    }
];

const SPEED_PROVIDER_CONCURRENCY =
    Math.max(
        1,
        Math.min(
            INDEPENDENT_SPEED_PROVIDERS.length,
            Number(process.env.HEALTHCHECK_SPEED_PROVIDER_CONCURRENCY) || 4
        )
    );

const MLAB_PROBE_SCRIPT =
    process.env.HEALTHCHECK_MLAB_PROBE_SCRIPT ||
    path.join(
        ROOT,
        "scripts",
        "ndt7-probe.py"
    );

const PYTHON_BIN =
    process.env.HEALTHCHECK_PYTHON ||
    "python3";

const HEALTH_CONCURRENCY =
    Math.max(
        1,
        Math.min(20, Number(process.env.HEALTHCHECK_CONCURRENCY) || 16)
    );

const MAX_VISIBLE_COUNTRIES =
    Math.max(
        1,
        Number(process.env.HEALTHCHECK_MAX_COUNTRIES) || 20
    );

const COUNTRY_POOL_SIZE =
    Math.max(
        1,
        Math.min(
            MAX_SERVERS_PER_REGULAR_COUNTRY,
            Number(process.env.HEALTHCHECK_COUNTRY_POOL_SIZE) ||
                MAX_SERVERS_PER_REGULAR_COUNTRY
        )
    );

const GAMING_MIN_KBPS =
    Math.max(
        128,
        Number(process.env.HEALTHCHECK_GAMING_MIN_KBPS) || 512
    );

const GAMING_MAX_LATENCY_MS =
    Math.max(
        20,
        Number(process.env.HEALTHCHECK_GAMING_MAX_LATENCY_MS) || 90
    );

const GAMING_MAX_LATENCY_SPREAD_MS =
    Math.max(
        5,
        Number(process.env.HEALTHCHECK_GAMING_MAX_LATENCY_SPREAD_MS) || 25
    );

const GAMING_BACKUP_MAX_LATENCY_MS =
    Math.max(
        GAMING_MAX_LATENCY_MS,
        Number(process.env.HEALTHCHECK_GAMING_BACKUP_MAX_LATENCY_MS) || 180
    );

const GAMING_BACKUP_MAX_LATENCY_SPREAD_MS =
    Math.max(
        GAMING_MAX_LATENCY_SPREAD_MS,
        Number(process.env.HEALTHCHECK_GAMING_BACKUP_MAX_LATENCY_SPREAD_MS) || 50
    );

const GAMING_BASE_SPEED_PROVIDER_COUNT = 3;

const GAMING_BACKUP_MIN_QUALITY_PASSES =
    Math.max(
        1,
        Math.min(
            GAMING_BASE_SPEED_PROVIDER_COUNT,
            Number(process.env.HEALTHCHECK_GAMING_BACKUP_MIN_QUALITY_PASSES) || 1
        )
    );

const FAST_TOP_N = Math.max(1, Number(process.env.HEALTHCHECK_FAST_TOP_N) || 3);
const GAMING_TOP_N = Math.max(1, Number(process.env.HEALTHCHECK_GAMING_TOP_N) || 3);
const GAMING_SERVERS_PER_COUNTRY = Math.max(
    1,
    Math.min(2, Number(process.env.HEALTHCHECK_GAMING_SERVERS_PER_COUNTRY) || 2)
);

const GAMING_MIN_QUALITY_PASSES =
    Math.max(
        1,
        Math.min(
            GAMING_BASE_SPEED_PROVIDER_COUNT,
            Number(process.env.HEALTHCHECK_GAMING_MIN_QUALITY_PASSES) || 1
        )
    );

const HEALTH_STATE_FILE =
    path.join(
        ROOT,
        "config",
        ".source-state.json"
    );

const GAMING_STATE_FILE =
    path.join(
        ROOT,
        "config",
        "gaming.json"
    );

const HEALTH_TARGET_URLS = String(
    process.env.HEALTHCHECK_TARGET_URLS ||
    [
        "https://www.gstatic.com/generate_204",
        "https://www.google.com/generate_204",
        "https://cp.cloudflare.com/generate_204"
    ].join(",")
)
    .split(/[,\r\n;]+/)
    .map(value => value.trim())
    .filter(Boolean);

const WHITE_LIST_HEALTH_TARGET_URLS = String(
    process.env.HEALTHCHECK_WHITE_LIST_TARGET_URLS ||
    [
        "https://ya.ru/",
        "https://yandex.ru/"
    ].join(",")
)
    .split(/[,\r\n;]+/)
    .map(value => value.trim())
    .filter(Boolean);

const HEALTH_MIN_TARGET_PASSES = Math.max(
    1,
    Math.min(
        HEALTH_TARGET_URLS.length,
        Number(process.env.HEALTHCHECK_MIN_TARGET_PASSES) || 2
    )
);

function extractWhiteListCountryFromRemarks(remarks = "") {
    return countryFromText(
        String(remarks || ""),
        { allowFlag: true }
    );
}

function resolveKnownCountry(value = "") {
    const country = normalizeCountryName(value);
    return flagForCountry(country) ? country : "";
}

function stripLinkRemark(link) {
    const raw = String(link || "").trim();
    if (!raw) return raw;

    const hashIndex = raw.indexOf("#");
    return hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
}

function sleep(ms) {
    return new Promise(
        resolve =>
            setTimeout(
                resolve,
                ms
            )
    );
}


function fingerprintLink(link) {
    return crypto.createHash("sha256").update(String(link)).digest("hex").slice(0, 12);
}

const MANAGED_REGULAR_RE = /^source-regular-\d+$/i;
const MANAGED_WHITE_LIST_RE = /^source-whitelist-\d+$/i;

function isManagedSourceId(id) {
    const value = String(id ?? "").trim();
    return MANAGED_REGULAR_RE.test(value) || MANAGED_WHITE_LIST_RE.test(value);
}

function renumberIndex(entries) {
    return entries.map(
        item => {
            if (!item || typeof item !== "object") {
                return item;
            }

            if (
                MANAGED_REGULAR_RE.test(
                    String(item.id || "")
                )
            ) {
                return {
                    ...item,
                    remarks:
                        String(item.remarks || "")
                            .replace(/\s+\d+\s*$/u, "")
                            .trim()
                };
            }

            return item;
        }
    );
}


function createLimiter(limit) {
    let active = 0;
    const queue = [];
    const pump = () => {
        while (active < limit && queue.length) {
            const next = queue.shift();
            active += 1;
            Promise.resolve().then(next.fn).then(next.resolve, next.reject).finally(() => {
                active -= 1;
                pump();
            });
        }
    };
    return fn => new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        pump();
    });
}

const checkHostHttpLimiter = createLimiter(CHECK_HOST_CONCURRENCY);
const speedProviderLimiter = createLimiter(SPEED_PROVIDER_GLOBAL_CONCURRENCY);
const mlabLocateLimiter = createLimiter(MLAB_LOCATE_CONCURRENCY);
const yandexProbeLimiter = createLimiter(YANDEX_PROBE_CONCURRENCY);

function isLteCandidate(item, sourceMeta = null) {
    return Boolean(sourceMeta?.whiteList || item?.whiteList === true || MANAGED_WHITE_LIST_RE.test(String(item?.id || "")));
}

function getTransportType(protocol = "") {
    return ["hysteria", "hysteria2", "tuic"].includes(String(protocol).trim().toLowerCase()) ? "udp" : "tcp";
}

async function requestJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            ...options,
            signal: controller.signal,
            headers: { accept: "application/json", ...(options.headers || {}) }
        });
        const text = await response.text();
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            const error = new Error(`non-JSON response (${response.status})`);
            error.status = response.status;
            const retryAfter = Number(response.headers.get("retry-after"));
            if (Number.isFinite(retryAfter) && retryAfter >= 0) {
                error.retryAfterMs = retryAfter * 1000;
            }
            throw error;
        }
        if (!response.ok) {
            const error = new Error(String(data?.error?.message || data?.message || text || `HTTP ${response.status}`));
            error.status = response.status;
            const retryAfter = Number(response.headers.get("retry-after"));
            if (Number.isFinite(retryAfter) && retryAfter >= 0) {
                error.retryAfterMs = retryAfter * 1000;
            }
            throw error;
        }
        return data;
    } finally {
        clearTimeout(timer);
    }
}

async function requestJsonWithRetries(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS, retries = REQUEST_RETRIES) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            return await requestJson(url, options, timeoutMs);
        } catch (error) {
            lastError = error;
            const status = Number(error?.status || 0);
            const retryable =
                status === 429 ||
                status === 408 ||
                status >= 500 ||
                /aborted|timeout/i.test(String(error?.message || ""));
            if (!retryable || attempt >= retries) throw error;

            const serverDelay = Number(error?.retryAfterMs);
                const exponential = status === 429
                ? 5000 * (2 ** attempt)
                : 750 * (attempt + 1);
            const jitter = Math.floor(Math.random() * 250);
            const delay = Number.isFinite(serverDelay)
                ? Math.max(serverDelay, exponential)
                : exponential;

            await sleep(Math.min(8000, delay + jitter));
        }
    }
    throw lastError || new Error("request failed");
}

const CHECK_HOST_TOTAL_MIN_INTERVAL_MS = Math.max(
    250,
    Number(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_TOTAL_MIN_INTERVAL_MS) ||
        Math.max(CHECK_HOST_API_MIN_INTERVAL_MS, CHECK_HOST_CREATE_MIN_INTERVAL_MS, CHECK_HOST_RESULT_MIN_INTERVAL_MS)
);

const checkHostRateState = {
    nextAt: 0,
    intervalMs: CHECK_HOST_TOTAL_MIN_INTERVAL_MS,
    minIntervalMs: CHECK_HOST_TOTAL_MIN_INTERVAL_MS,
    maxIntervalMs: 1800,
    cooldownUntil: 0,
};

const checkHostRateTelemetry = {
    calls: 0,
    rateLimited429: 0,
    serverErrors5xx: 0,
    requestTimeouts: 0,
    otherErrors: 0,
    maxIntervalMs: CHECK_HOST_TOTAL_MIN_INTERVAL_MS,
    events: [],
};

const CHECK_HOST_RATE_EVENT_LIMIT = 250;

let checkHostRateQueueTail = Promise.resolve();

async function scheduleCheckHostApiRequest(fn, kind = "result") {
    // Check-Host exposes one API budget to the runner. The previous scheduler
    // reserved future slots before requests actually started. That meant that
    // after a 429 increased interval/cooldown, already-reserved old slots kept
    // firing at the old rate and created a burst of additional 429s.
    //
    // Serialize admission to the global queue instead: a caller receives its
    // slot only after the previous call has finished, and the current interval
    // is therefore always the interval that was actually in force.
    let releaseQueueTurn;
    const queueTurn = new Promise(resolve => {
        releaseQueueTurn = resolve;
    });
    const previous = checkHostRateQueueTail;
    checkHostRateQueueTail = previous.then(() => queueTurn, () => queueTurn);
    await previous.catch(() => {});

    const state = checkHostRateState;
    const queuedAt = Date.now();
    let startedAt = 0;

    try {
        const waitUntil = Math.max(Date.now(), state.nextAt, state.cooldownUntil);
        if (waitUntil > Date.now()) {
            await sleep(waitUntil - Date.now());
        }

        const cooldownWait = state.cooldownUntil - Date.now();
        if (cooldownWait > 0) await sleep(cooldownWait);

        // Only now reserve the next slot, immediately before starting the API
        // call. This prevents stale pre-reserved slots after adaptive backoff.
        startedAt = Date.now();
        state.nextAt = startedAt + state.intervalMs;

        try {
            checkHostRateTelemetry.calls += 1;
            const result = await checkHostHttpLimiter(fn);

            state.intervalMs = Math.max(
                state.minIntervalMs,
                Math.round(state.intervalMs * 0.96)
            );
            return result;
        } catch (error) {
            const status = Number(error?.status || 0);
            const message = String(error?.message || "");
            if (status === 429) checkHostRateTelemetry.rateLimited429 += 1;
            else if (status >= 500) checkHostRateTelemetry.serverErrors5xx += 1;
            else if (/aborted|timeout|timed out/i.test(message)) checkHostRateTelemetry.requestTimeouts += 1;
            else checkHostRateTelemetry.otherErrors += 1;

            const beforeIntervalMs = state.intervalMs;
            let retryAfterMs = null;
            if (status === 429 || status >= 500) {
                const parsedRetryAfter = Number(error?.retryAfterMs);
                retryAfterMs = Number.isFinite(parsedRetryAfter) ? parsedRetryAfter : null;
                const multiplier = status === 429 ? 2.0 : 1.5;

                state.intervalMs = Math.min(
                    state.maxIntervalMs,
                    Math.max(
                        state.minIntervalMs,
                        Math.round(state.intervalMs * multiplier)
                    )
                );
                checkHostRateTelemetry.maxIntervalMs = Math.max(
                    checkHostRateTelemetry.maxIntervalMs,
                    state.intervalMs
                );

                const baseCooldownMs = status === 429 ? 3000 : 1200;
                const cooldownMs = Number.isFinite(retryAfterMs)
                    ? Math.max(baseCooldownMs, retryAfterMs)
                    : baseCooldownMs;

                state.cooldownUntil = Date.now() + Math.min(12000, cooldownMs);
                state.nextAt = Math.max(state.nextAt, state.cooldownUntil);
            }

            if (checkHostRateTelemetry.events.length < CHECK_HOST_RATE_EVENT_LIMIT) {
                checkHostRateTelemetry.events.push({
                    kind,
                    status,
                    beforeIntervalMs,
                    afterIntervalMs: state.intervalMs,
                    retryAfterMs,
                    cooldownMs: state.cooldownUntil > Date.now()
                        ? state.cooldownUntil - Date.now()
                        : 0,
                    queueWaitMs: startedAt && queuedAt ? Math.max(0, startedAt - queuedAt) : 0,
                    timestamp: new Date().toISOString(),
                });
            }

            throw error;
        }
    } finally {
        releaseQueueTurn();
    }
}


function parseCheckHostNode(raw, node, transport = "tcp") {
    if (raw == null) {
        return { node, reachable: false, inconclusive: true, latencyMs: 0, error: "still performing" };
    }

    const first = Array.isArray(raw) ? raw[0] : raw;
    if (first && typeof first === "object") {
        if (Number.isFinite(Number(first.time))) {
            return {
                node,
                reachable: true,
                inconclusive: false,
                latencyMs: Number(first.time) * 1000,
                error: ""
            };
        }

        const error = String(first.error || first.message || "").trim();
        const hasUdpTimeout =
            transport === "udp" &&
            (first.timeout === true || Number(first.timeout) > 0);

        // Check-Host's UDP result may encode a non-refused probe as a raw
        // object like { address: "…", timeout: 1 } without an `error` field.
        // The LTE transport policy intentionally treats that state as
        // "open or filtered"/UDP-usable and left the real protocol proof to
        // Xray. Preserve the same semantics in the production gate so
        // Hysteria2/TUIC candidates are not discarded before Xray.
        if (transport === "udp" && (hasUdpTimeout || /open or filtered|filtered|timeout|timed? out/i.test(error))) {
            return {
                node,
                reachable: false,
                inconclusive: true,
                udpUsable: true,
                latencyMs: 0,
                error: error || "open or filtered"
            };
        }

        return {
            node,
            reachable: false,
            inconclusive: false,
            latencyMs: 0,
            error: error || "unreachable"
        };
    }

    return {
        node,
        reachable: false,
        inconclusive: transport === "udp",
        udpUsable: transport === "udp",
        latencyMs: 0,
        error: String(first || "unreachable")
    };
}

async function resolveRussianCheckHostNodes() {
    const supportedNodes = [...new Set(CHECK_HOST_RUSSIA_NODES
        .map(value => String(value).trim().toLowerCase())
        .filter(Boolean))];
    const explicitOverride = String(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_NODES || "").trim();
    if (explicitOverride) {
        const requested = new Set(explicitOverride.split(/[,:;\s]+/u).map(value => value.trim().toLowerCase()).filter(Boolean));
        const configured = supportedNodes.filter(node => requested.has(node));
        if (configured.length) return configured;
        throw new Error("HEALTHCHECK_RUSSIA_CHECK_HOST_NODES does not contain any supported ru1–ru5 checker");
    }

    try {
        // /nodes/hosts is the provider's published inventory. It is the only
        // reliable way to distinguish a currently published ru4/ru5 checker
        // from one that exists in our policy but is not online/published today.
        const inventory = await requestJson(
            `${CHECK_HOST_API_BASE}/nodes/hosts`,
            { headers: { "user-agent": "enter-config-russia-inventory/1.0" } },
            Math.max(5000, Math.min(10000, CHECK_HOST_RESULT_TIMEOUT_MS * 2))
        );
        const published = selectPublishedCheckHostNodes(inventory);
        if (published === null) throw new Error("Check-Host /nodes/hosts returned an unexpected response shape");
        console.log(`RUSSIA CHECK-HOST INVENTORY: ${published.length}/5 published: ${published.join(",") || "none"}`);
        return published;
    } catch (error) {
        // Preserve the deployed three-node checker set during a temporary
        // inventory API outage. The canary stage still verifies its operation.
        const fallback = [...CHECKER_POLICY.defaultNodes];
        console.warn(`RUSSIA CHECK-HOST INVENTORY FALLBACK: ${error?.message || error}; using ${fallback.join(",")}`);
        return fallback;
    }
}

function getRussiaCheckerLocation(node) {
    const configuredMap = String(process.env.HEALTHCHECK_RUSSIA_CHECK_HOST_LOCATION_MAP || "").trim();
    if (configuredMap) {
        try {
            const parsed = JSON.parse(configuredMap);
            const override = parsed?.[node];
            if (override && typeof override === "object") {
                return {
                    city: String(override.city || "").trim() || "Unknown",
                    cityGroup: String(override.cityGroup || "").trim().toLowerCase() || "other",
                };
            }
        } catch {}
    }
    return RUSSIA_CHECKER_LOCATION_DEFAULTS[node] || {
        city: "Unknown",
        cityGroup: "other",
    };
}

function selectRussiaGateCanaryItems(items) {
    const sourceItems = Array.isArray(items) ? items.filter(Boolean) : [];
    const regularItems = sourceItems.filter(
        item => !MANAGED_WHITE_LIST_RE.test(String(item?.id || ""))
    );
    const canaryItems = regularItems.length ? regularItems : sourceItems;
    const groups = new Map();

    for (const item of canaryItems) {
        const link = String(item?.link || "").trim();
        if (!link) continue;

        // Preflight always uses TCP Connect. It measures whether a Check-Host
        // node returns a definitive result, not whether this target speaks TCP.
        // That also lets UDP-only pools (Hysteria/TUIC) verify checker liveness.
        const key = russiaGateEndpointKey(item);
        if (groups.has(key)) continue;
        let url;
        try {
            url = new URL(link);
        } catch {
            continue;
        }

        const country = String(item?.country || "").trim() ||
            String(item?.remarks || "").replace(/^\S+\s*/, "").replace(/\s+\d+$/, "").trim() ||
            "Unknown";
        const bucket = groups.get(country) || [];
        bucket.push({ item, key, url });
        groups.set(country, bucket);
    }

    // Prefer regular-pool endpoints to keep preflight aligned with the
    // published country policy. If the source set contains only whitelist/LTE
    // servers, use those as canaries rather than failing open/closed by accident.
    // This prevents excluded countries (notably external Germany) from being
    // selected for source checks when regular candidates are available.
    const preferredCountries = [...REGULAR_COUNTRY_RANK.keys()];
    const preferred = [];
    const preferredKeys = new Set();
    for (const country of preferredCountries) {
        const key = country.toLowerCase();
        const actual = [...groups.keys()].find(candidate => String(candidate).trim().toLowerCase() === key);
        if (actual && !preferredKeys.has(actual.toLowerCase())) {
            preferred.push(actual);
            preferredKeys.add(actual.toLowerCase());
        }
    }
    const remaining = [...groups.keys()]
        .filter(country => !preferredKeys.has(String(country).trim().toLowerCase()))
        .sort((a, b) => a.localeCompare(b));
    const countryOrder = [...preferred, ...remaining];

    const selected = [];
    const selectedKeys = new Set();
    for (const country of countryOrder) {
        const candidates = groups.get(country) || [];
        candidates.sort((a, b) => String(a.item?.id || "").localeCompare(String(b.item?.id || "")));
        const candidate = candidates.find(row => !selectedKeys.has(row.key));
        if (!candidate) continue;
        selected.push(candidate);
        selectedKeys.add(candidate.key);
        if (selected.length >= RUSSIA_GATE_CANARY_COUNT) break;
    }

    return selected;
}

async function createCheckHostRequest(url, protocol, nodes) {
    const transport = getTransportType(protocol);
    const checkType = transport === "udp" ? "udp" : "tcp";
    const params = new URLSearchParams({
        host: `${url.hostname}:${Number(url.port || 443)}`,
        max_nodes: String(nodes.length)
    });
    for (const node of nodes) params.append("node", node);

    const createUrl = `${CHECK_HOST_API_BASE}/check-${checkType}?${params}`;
    for (let createAttempt = 0; createAttempt < 4; createAttempt += 1) {
        try {
            const created = await scheduleCheckHostApiRequest(
                () => requestJson(
                    createUrl,
                    { headers: { "user-agent": "enter-config-russia-health/1.0" } },
                    CHECK_HOST_CREATE_TIMEOUT_MS
                ),
                "create"
            );
            const requestId = String(created?.request_id || "").trim();
            if (!requestId) throw new Error("missing Check-Host request_id");
            return { requestId, transport, checkType, nodes: [...nodes], createdAt: Date.now() };
        } catch (error) {
            const status = Number(error?.status || 0);
            // Creation is not idempotent: a timeout/5xx may have created the
            // request even if the response never reached us. Never replay such
            // a request. HTTP 429 is the only safe create retry because the
            // provider rejected the request before issuing a request_id.
            if (status !== 429 || createAttempt >= 3) throw error;

            const serverDelay = Number(error?.retryAfterMs);
            const backoff = 2000 * Math.min(4, createAttempt + 1);
            const delay = Number.isFinite(serverDelay) ? Math.max(serverDelay, backoff) : backoff;
            await sleep(Math.min(20000, delay));
        }
    }
    throw new Error("Check-Host create failed");
}

function evaluateCheckHostPayload(payload, transport, nodes, requiredReachable = ACTIVE_CHECK_HOST_GATE_QUORUM) {
    const parsed = nodes.map(node => parseCheckHostNode(payload?.[node] ?? null, node, transport));
    const reachable = parsed.filter(x => x.reachable);
    // A UDP timeout/open-filtered response remains a usable transport signal,
    // not a checker outage. All other inconclusive results are provider-side
    // uncertainty and must be allowed to reach the Globalping fallback.
    const unresolved = parsed.filter(x => x.inconclusive && !x.udpUsable);
    const positive = transport === "udp"
        ? parsed.filter(x => x.reachable || x.udpUsable)
        : reachable;

    if (positive.length >= requiredReachable) {
        return {
            done: true,
            result: {
                provider: "check-host",
                ok: true,
                unavailable: false,
                inconclusive: false,
                transport,
                nodesTested: parsed.length,
                nodesReachable: positive.length,
                nodesInconclusive: unresolved.length,
                quorumRequired: requiredReachable,
                quorumMet: true,
                minLatencyMs: reachable.length ? Math.min(...reachable.map(x => x.latencyMs)) : 0,
                results: parsed
            }
        };
    }

    if (positive.length + unresolved.length >= requiredReachable && unresolved.length > 0) {
        return { done: false, parsed };
    }

    return {
        done: true,
        result: {
            provider: "check-host",
            ok: false,
            unavailable: false,
            inconclusive: false,
            transport,
            nodesTested: parsed.length,
            nodesReachable: positive.length,
            nodesInconclusive: 0,
            quorumRequired: requiredReachable,
            quorumMet: false,
            minLatencyMs: reachable.length ? Math.min(...reachable.map(x => x.latencyMs)) : 0,
            results: parsed
        }
    };
}


async function pollCheckHostRequest(request, options = {}) {
    const pollLimitMs = Math.max(
        CHECK_HOST_POLL_MS,
        Number(options.maxPollMs) || CHECK_HOST_MAX_POLL_MS
    );
    const gracePollMs = Math.max(
        0,
        Number(options.gracePollMs) || CHECK_HOST_GRACE_POLL_MS
    );
    const requiredReachable = Math.max(1, Number(options.requiredReachable) || ACTIVE_CHECK_HOST_GATE_QUORUM);
    const totalPollLimitMs = pollLimitMs + gracePollMs;
    const started = Date.now();
    let pollDelayMs = Math.max(900, Math.min(2500, CHECK_HOST_POLL_MS));
    let firstPoll = true;
    let transientErrors = 0;
    let lastError = null;

    while (Date.now() - started <= totalPollLimitMs) {
        await sleep(firstPoll ? 500 : pollDelayMs);
        firstPoll = false;

        try {
            const payload = await scheduleCheckHostApiRequest(
                () => requestJson(
                    `${CHECK_HOST_API_BASE}/check-result/${encodeURIComponent(request.requestId)}`,
                    { headers: { "user-agent": "enter-config-russia-health/1.0" } },
                    CHECK_HOST_RESULT_TIMEOUT_MS
                ),
                "result"
            );
            transientErrors = 0;
            const evaluation = evaluateCheckHostPayload(payload, request.transport, request.nodes, requiredReachable);
            if (evaluation.done) return evaluation.result;
            pollDelayMs = Math.min(5000, Math.max(900, Math.round(pollDelayMs * 1.18)));
        } catch (error) {
            lastError = error;
            const status = Number(error?.status || 0);
            const retryable =
                status === 429 || status === 408 || status >= 500 ||
                /aborted|timeout|timed out|fetch failed/i.test(String(error?.message || ""));
            if (!retryable) throw error;

            transientErrors += 1;
            const serverDelay = Number(error?.retryAfterMs);
            const backoff = status === 429
                ? 1500 * Math.min(6, transientErrors)
                : 1000 * Math.min(6, transientErrors);
            const delay = Number.isFinite(serverDelay) ? Math.max(serverDelay, backoff) : backoff;
            await sleep(Math.min(12000, delay));
            pollDelayMs = Math.min(5000, Math.max(900, Math.round(pollDelayMs * 1.35)));
        }
    }

    console.warn(
        `RUSSIA CHECK-HOST POLL TIMEOUT: requestId=${request.requestId}; ` +
        `primary=${Math.round(pollLimitMs / 1000)}s; ` +
        `grace=${Math.round(gracePollMs / 1000)}s; ` +
        `no duplicate request will be created`
    );

    return {
        provider: "check-host",
        ok: false,
        unavailable: true,
        inconclusive: request.transport === "udp",
        transport: request.transport,
        checkType: request.checkType,
        requestId: request.requestId,
        rateLimited: Number(lastError?.status || 0) === 429,
        error: lastError?.message
            ? `Check-Host polling timeout after transient errors: ${lastError.message}`
            : "Check-Host polling timeout"
    };
}

async function checkHostRussia(url, protocol, nodes = ACTIVE_CHECK_HOST_RUSSIA_NODES, options = {}) {
    try {
        const request = await createCheckHostRequest(url, protocol, nodes);
        return await pollCheckHostRequest(request, options);
    } catch (error) {
        return {
            provider: "check-host",
            ok: false,
            unavailable: true,
            inconclusive: false,
            transport: getTransportType(protocol),
            checkType: getTransportType(protocol) === "udp" ? "udp" : "tcp",
            rateLimited: Number(error?.status || 0) === 429,
            error: error?.message || String(error)
        };
    }
}


async function pollCheckHostRequestUntilNodesSettled(request, { timeoutMs = RUSSIA_GATE_CANARY_TIMEOUT_MS, pollMs = RUSSIA_GATE_CANARY_POLL_MS } = {}) {
    const startedAt = Date.now();
    let delayMs = 1000;
    let lastParsed = request.nodes.map(node => parseCheckHostNode(null, node, request.transport));
    let lastError = null;

    while (Date.now() - startedAt < timeoutMs) {
        try {
            const payload = await scheduleCheckHostApiRequest(
                () => requestJson(
                    `${CHECK_HOST_API_BASE}/check-result/${encodeURIComponent(request.requestId)}`,
                    { headers: { "user-agent": "enter-config-russia-preflight/1.0" } },
                    CHECK_HOST_RESULT_TIMEOUT_MS
                ),
                "canary-result"
            );
            lastParsed = request.nodes.map(node =>
                parseCheckHostNode(payload?.[node] ?? null, node, request.transport)
            );
            lastError = null;

            if (lastParsed.every(row => !row.inconclusive)) {
                return {
                    settled: true,
                    results: lastParsed,
                    elapsedMs: Date.now() - startedAt,
                    error: "",
                };
            }
        } catch (error) {
            lastError = error;
            const status = Number(error?.status || 0);
            const transient = status === 429 || status === 408 || status >= 500 ||
                /aborted|timeout|timed out|fetch failed/i.test(String(error?.message || ""));
            if (!transient) break;
        }

        const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
        if (remainingMs <= 0) break;
        await sleep(Math.min(delayMs, pollMs, remainingMs));
        delayMs = Math.min(pollMs, Math.round(delayMs * 1.3));
    }

    return {
        settled: false,
        results: lastParsed,
        elapsedMs: Date.now() - startedAt,
        error: lastError?.message || "Check-Host canary remained unresolved",
    };
}

function buildRussiaCanaryNodeStats(configuredNodes, canaryOutcomes, canaryCount) {
    return configuredNodes.map(node => {
        const samples = [];
        for (const outcome of canaryOutcomes) {
            const row = outcome.results.find(result => result?.node === node);
            if (row) samples.push(row);
        }
        const reachableSamples = samples.filter(row => row.reachable === true);
        const reachable = reachableSamples.length;
        const inconclusive = samples.filter(row => row.inconclusive === true).length;
        const failed = Math.max(0, samples.length - reachable - inconclusive);
        const resolved = reachable + failed;
        const coverageRate = canaryCount > 0 ? resolved / canaryCount : 0;
        const location = getRussiaCheckerLocation(node);
        return {
            node,
            ...location,
            canaryChecks: canaryCount,
            resolved,
            reachable,
            failed,
            inconclusive,
            timeouts: samples.filter(row => /timeout|timed out|aborted/i.test(String(row.error || ""))).length,
            coverageRate: Number(coverageRate.toFixed(4)),
            // `reachable` is a count; calculate latency from the sample rows.
            minLatencyMs: reachableSamples.length
                ? Math.min(...reachableSamples.map(row => Number(row.latencyMs) || 0))
                : 0,
        };
    });
}

async function checkHostProviderPreflight(items = []) {
    const configured = [...ACTIVE_CHECK_HOST_RUSSIA_NODES];
    const canaries = selectRussiaGateCanaryItems(items);
    const canaryOutcomes = new Array(canaries.length);

    if (configured.length === 0) {
        return {
            nodeProbes: [],
            canary: {
                requested: RUSSIA_GATE_CANARY_COUNT,
                selected: [],
                reliable: false,
                settledChecks: 0,
                minSettledChecks: RUSSIA_GATE_CANARY_MIN_RESOLVED,
                timeoutMs: RUSSIA_GATE_CANARY_TIMEOUT_MS,
                nodeStats: [],
                outcomes: [],
            },
            liveNodes: [],
            selectedLiveNodes: [],
            nodesTested: 0,
            nodesUsable: 0,
            nodesReachable: 0,
            quorumRequired: 0,
            quorumMet: false,
            checkerMode: "unavailable",
            selectionReason: "No Russian Check-Host checker is currently published; using Globalping fallback.",
        };
    }

    // A failed target response still proves that a checker itself is
    // operational. Run a small bounded number of canaries in parallel: the
    // global Check-Host scheduler still paces API calls, while a missing ru1
    // no longer forces eight full timeout windows one after another.
    let nextCanaryIndex = 0;
    const canaryWorker = async () => {
        while (true) {
            const index = nextCanaryIndex++;
            if (index >= canaries.length) return;
            const canary = canaries[index];
            try {
                const request = await createCheckHostRequest(canary.url, "tcp", configured);
                const probe = await pollCheckHostRequestUntilNodesSettled(request);
                canaryOutcomes[index] = {
                    endpointKey: canary.key,
                    id: canary.item?.id || "",
                    country: canary.item?.country || "",
                    settled: probe.settled,
                    results: probe.results,
                    elapsedMs: probe.elapsedMs,
                    error: probe.error || "",
                };
            } catch (error) {
                canaryOutcomes[index] = {
                    endpointKey: canary.key,
                    id: canary.item?.id || "",
                    country: canary.item?.country || "",
                    settled: false,
                    results: configured.map(node => parseCheckHostNode(null, node, "tcp")),
                    elapsedMs: 0,
                    error: error?.message || String(error),
                };
            }
        }
    };
    const canaryConcurrency = Math.min(4, Math.max(1, canaries.length));
    await Promise.all(Array.from({ length: canaryConcurrency }, () => canaryWorker()));

    const canaryStats = buildRussiaCanaryNodeStats(configured, canaryOutcomes, canaries.length);
    const minimumResolved = RUSSIA_GATE_CANARY_MIN_RESOLVED;
    const operationalNodes = canaryStats.filter(row => row.resolved >= minimumResolved);
    const requiredNodeQuorum = getCheckHostQuorum(configured.length);
    const enoughCanaries = canaries.length >= minimumResolved;
    const fullQuorumAvailable = enoughCanaries && operationalNodes.length >= requiredNodeQuorum;
    // Preserve the legacy 1 Check-Host + 2 Globalping hybrid for small pools.
    // The hybrid is intentionally disabled for 4/5 published checkers: those
    // inventories require at least three operational checkers before use.
    const hybridAvailable = enoughCanaries && configured.length <= 3 && operationalNodes.length === 1;
    const quorumAvailable = fullQuorumAvailable || hybridAvailable;
    // For four/five published nodes, retain the complete published set in
    // every endpoint request so the decision is 3/4 or 3/5. For pools of three
    // or fewer, keep the previous behaviour: test only canary-operational
    // checkers, with the established one-checker + Globalping hybrid fallback.
    const selectedLiveNodes = configured.length >= 4
        ? fullQuorumAvailable ? [...configured] : []
        : fullQuorumAvailable
            ? operationalNodes.map(row => row.node)
            : hybridAvailable ? [operationalNodes[0].node] : [];
    const availableNodeQuorum = selectedLiveNodes.length === 1
        ? 1
        : selectedLiveNodes.length >= 2 ? requiredNodeQuorum : 0;
    const checkerMode = selectedLiveNodes.length === 1
        ? "hybrid-1-checkhost-plus-2-globalping"
        : selectedLiveNodes.length > 1
            ? `quorum-${availableNodeQuorum}-of-${selectedLiveNodes.length}`
            : "unavailable";
    const selectionReason = quorumAvailable
        ? selectedLiveNodes.length === 1
            ? `1/${configured.length} published Check-Host node passed canary preflight; each endpoint will use one Check-Host vote plus two Globalping Russian-location votes (2/3 total).`
            : configured.length >= 4
                ? `${operationalNodes.length}/${configured.length} published Check-Host nodes passed canary preflight; every endpoint will be checked through all ${selectedLiveNodes.length} published nodes with quorum ${availableNodeQuorum}/${selectedLiveNodes.length}.`
                : `${selectedLiveNodes.length}/${configured.length} published Check-Host nodes passed canary preflight and were selected for each endpoint with quorum ${availableNodeQuorum}/${selectedLiveNodes.length}.`
        : `Only ${operationalNodes.length}/${configured.length} published Check-Host nodes passed the canary threshold; ${requiredNodeQuorum} are required (${canaryStats.map(row => `${row.node}=${row.resolved}/${canaries.length}`).join(", ")}); using Globalping fallback.`;

    return {
        nodeProbes: canaryStats.map(row => ({
            node: row.node,
            reachable: row.resolved > 0,
            inconclusive: row.resolved === 0,
            timeout: row.timeouts > 0,
            rateLimited: false,
            error: row.resolved >= minimumResolved ? "" : "Insufficient definitive canary results",
            latencyMs: row.minLatencyMs || 0,
        })),
        canary: {
            requested: RUSSIA_GATE_CANARY_COUNT,
            selected: canaries.map(item => ({
                id: item.item?.id || "",
                country: item.item?.country || "",
                endpointKey: item.key,
            })),
            reliable: quorumAvailable,
            settledChecks: canaryOutcomes.filter(outcome => outcome.settled).length,
            minSettledChecks: minimumResolved,
            timeoutMs: RUSSIA_GATE_CANARY_TIMEOUT_MS,
            nodeStats: canaryStats,
            outcomes: canaryOutcomes,
        },
        liveNodes: canaryStats.filter(row => row.resolved > 0).map(row => row.node),
        selectedLiveNodes,
        nodesTested: configured.length,
        nodesUsable: operationalNodes.length,
        nodesReachable: operationalNodes.length,
        quorumRequired: availableNodeQuorum,
        quorumMet: quorumAvailable,
        checkerMode,
        selectionReason,
    };
}

async function runRussiaGateEndpointCoordinator(endpointGroups, { maxInFlight = CHECK_HOST_MAX_IN_FLIGHT } = {}) {
    const startedAt = Date.now();
    const outcomes = new Map();
    const createFailures = [];
    const diagnosticPendingRequests = [];
    let deferredPendingRequests = [];
    let completed = 0;

    // Keep the provider-side asynchronous workset bounded. Creating hundreds of
    // Check-Host jobs up front makes the provider queue the checks itself; result
    // polling then observes many long-lived null responses. A bounded active
    // window preserves the same positive-reachability decision rule while preventing that
    // provider-side backlog.
    const activeWindow = Math.max(
        maxInFlight,
        Math.min(24, Number(process.env.HEALTHCHECK_RUSSIA_ACTIVE_WINDOW) || 24)
    );
    const coordinatorPollRounds = Math.max(
        2,
        Math.min(6, Number(process.env.HEALTHCHECK_RUSSIA_COORDINATOR_POLL_ROUNDS) || 6)
    );
    const coordinatorInitialDelayMs = Math.max(
        250,
        Math.min(4000, Number(process.env.HEALTHCHECK_RUSSIA_COORDINATOR_INITIAL_DELAY_MS) || 900)
    );
    const coordinatorRoundDelayMs = Math.max(
        250,
        Math.min(5000, Number(process.env.HEALTHCHECK_RUSSIA_COORDINATOR_ROUND_DELAY_MS) || 700)
    );
    const coordinatorFinalDrainMs = CHECK_HOST_COORDINATOR_FINAL_DRAIN_MS;
    const coordinatorFinalPollMs = CHECK_HOST_COORDINATOR_FINAL_POLL_MS;

    async function runBoundedPool(items, workerLimit, fn) {
        let cursor = 0;
        const workerCount = Math.max(1, Math.min(workerLimit, items.length || 1));
        const workers = Array.from({ length: workerCount }, async () => {
            while (true) {
                const index = cursor++;
                if (index >= items.length) return;
                await fn(items[index]);
            }
        });
        await Promise.all(workers);
    }

    const makeTimeoutProbe = (group, errorMessage) => ({
        required: true,
        skipped: false,
        gatePassed: false,
        gatePending: true,
        reason: errorMessage,
        providersUnavailable: true,
        transport: getTransportType(getProtocol(group.representative.link || "")),
        primaryChecker: {
            node: ACTIVE_CHECK_HOST_RUSSIA_NODES[0] || CHECKER_POLICY.primaryNode,
            positive: false,
            status: "not-tested",
            reachable: false,
            udpUsable: false,
            inconclusive: true,
            latencyMs: 0,
        },
        checkHost: {
            provider: "check-host",
            ok: false,
            unavailable: true,
            inconclusive: false,
            rateLimited: false,
            error: errorMessage
        },
        checkedAt: Date.now()
    });

    const shouldRecheckTwoOfTwo = evaluation => {
        if (!evaluation?.done || !evaluation.result?.results) return false;
        if (ACTIVE_CHECK_HOST_GATE_QUORUM !== 2 || ACTIVE_CHECK_HOST_RUSSIA_NODES.length > 3) return false;
        const rows = Array.isArray(evaluation.result.results) ? evaluation.result.results : [];
        const positive = rows.filter(row => entryTransportIsPositive(row));
        const definitive = rows.filter(row => !row?.inconclusive);
        return positive.length === 1 && definitive.length === 2;
    };

    function entryTransportIsPositive(row) {
        return Boolean(row?.reachable || row?.udpUsable);
    }

    async function recheckSinglePositive(entry, initialEvaluation) {
        if (!shouldRecheckTwoOfTwo(initialEvaluation)) return initialEvaluation;

        try {
            const request = await createCheckHostRequest(
                entry.url,
                entry.group.representative.protocol || getProtocol(entry.group.representative.link || ""),
                ACTIVE_CHECK_HOST_RUSSIA_NODES
            );
            const retryResult = await pollCheckHostRequest(request, {
                maxPollMs: RUSSIA_GATE_RECHECK_TIMEOUT_MS,
                gracePollMs: RUSSIA_GATE_RECHECK_GRACE_MS,
                requiredReachable: ACTIVE_CHECK_HOST_GATE_QUORUM,
            });
            retryResult.recheck = {
                attempted: true,
                initial: initialEvaluation.result,
                passed: Boolean(retryResult?.ok),
                performedAt: new Date().toISOString(),
            };
            return { done: true, result: retryResult };
        } catch (error) {
            initialEvaluation.result.recheck = {
                attempted: true,
                passed: false,
                error: error?.message || String(error),
                performedAt: new Date().toISOString(),
            };
        }

        initialEvaluation.result.recheck = initialEvaluation.result.recheck || {
            attempted: true,
            passed: false,
            performedAt: new Date().toISOString(),
        };
        return initialEvaluation;
    }

    for (let batchStart = 0; batchStart < endpointGroups.length; batchStart += activeWindow) {
        const batch = endpointGroups.slice(batchStart, batchStart + activeWindow);
        const createdRequests = [];

        // Phase A: create only a bounded number of provider-side jobs.
        await runBoundedPool(batch, maxInFlight, async group => {
            let url;
            try {
                url = new URL(String(group.representative.link || "").trim());
            } catch {
                outcomes.set(group.key, {
                    required: true,
                    skipped: false,
                    gatePassed: false,
                    gatePending: false,
                    reason: "invalid URL",
                    checkedAt: Date.now()
                });
                completed += 1;
                return;
            }

            try {
                const request = await createCheckHostRequest(
                    url,
                    group.representative.protocol || getProtocol(group.representative.link || ""),
                    ACTIVE_CHECK_HOST_RUSSIA_NODES
                );
                createdRequests.push({ group, url, request });
            } catch (error) {
                const message = `Check-Host create failed: ${error?.message || String(error)}`;
                outcomes.set(group.key, makeTimeoutProbe(group, message));
                createFailures.push(group.key);
                completed += 1;
            }
        });

        let pending = [...createdRequests];
        if (pending.length) await sleep(coordinatorInitialDelayMs);

        // Phase B: drain this provider-side window before creating the next one.
        // No endpoint is polled in a worker-local loop; pending jobs simply move
        // to the next centralized result round.
        for (let round = 0; round < coordinatorPollRounds && pending.length; round += 1) {
            const current = pending;
            const nextPending = [];

            await runBoundedPool(current, maxInFlight, async entry => {
                try {
                    const payload = await scheduleCheckHostApiRequest(
                        () => requestJson(
                            `${CHECK_HOST_API_BASE}/check-result/${encodeURIComponent(entry.request.requestId)}`,
                            { headers: { "user-agent": "enter-config-russia-health/1.0" } },
                            CHECK_HOST_RESULT_TIMEOUT_MS
                        ),
                        "result"
                    );

                    const evaluation = evaluateCheckHostPayload(
                        payload,
                        entry.request.transport,
                        entry.request.nodes
                    );

                    if (evaluation.done) {
                        const finalEvaluation = await recheckSinglePositive(entry, evaluation);
                        const probe = await checkRussiaReachabilityFromProbe(
                            entry.group.representative,
                            entry.url,
                            entry.group.representative.protocol || getProtocol(entry.group.representative.link || ""),
                            finalEvaluation.result
                        );
                        outcomes.set(entry.group.key, probe);
                        completed += 1;
                    } else {
                        nextPending.push(entry);
                    }
                } catch (error) {
                    const status = Number(error?.status || 0);
                    const transient =
                        status === 429 || status === 408 || status >= 500 ||
                        /aborted|timeout|timed out|fetch failed/i.test(String(error?.message || ""));

                    if (transient && round + 1 < coordinatorPollRounds) {
                        nextPending.push(entry);
                    } else {
                        const message = `Check-Host result failed: ${error?.message || String(error)}`;
                        const probe = makeTimeoutProbe(entry.group, message);
                        probe.checkHost.rateLimited = status === 429;
                        outcomes.set(entry.group.key, probe);
                        completed += 1;
                    }
                }
            });

            pending = nextPending;

            const elapsed = Math.max(1, Date.now() - startedAt);
            const rate = completed / (elapsed / 1000);
            const remaining = Math.max(0, endpointGroups.length - completed);
            const eta = rate > 0 ? Math.round(remaining / rate) : 0;
            console.log(
                `RUSSIA COORDINATOR POLL BATCH ${Math.floor(batchStart / activeWindow) + 1}: ` +
                `round ${round + 1}/${coordinatorPollRounds}; ` +
                `batch=${batchStart + 1}-${Math.min(batchStart + activeWindow, endpointGroups.length)}; ` +
                `resolved=${completed}/${endpointGroups.length}; pendingInBatch=${pending.length}; ` +
                `rate=${rate.toFixed(2)}/s; eta=${eta}s`
            );

            if (pending.length && round + 1 < coordinatorPollRounds) {
                await sleep(coordinatorRoundDelayMs);
            }
        }

        deferredPendingRequests.push(...pending.map(entry => ({
            ...entry,
            batchStart: batchStart + 1,
            batchEnd: Math.min(batchStart + activeWindow, endpointGroups.length),
        })));
    }

    // Only the requests still unresolved after their normal bounded window are
    // drained here. This avoids keeping every batch alive for slow jobs while
    // giving rare long-running Check-Host operations additional time.
    let finalDrainResolved = 0;
    let finalDrainRound = 0;
    const finalDrainStartedAt = Date.now();

    while (deferredPendingRequests.length && Date.now() - finalDrainStartedAt < coordinatorFinalDrainMs) {
        finalDrainRound += 1;
        const current = deferredPendingRequests;
        const nextPending = [];

        await runBoundedPool(current, maxInFlight, async entry => {
            try {
                const payload = await scheduleCheckHostApiRequest(
                    () => requestJson(
                        `${CHECK_HOST_API_BASE}/check-result/${encodeURIComponent(entry.request.requestId)}`,
                        { headers: { "user-agent": "enter-config-russia-health/1.0" } },
                        CHECK_HOST_RESULT_TIMEOUT_MS
                    ),
                    "result-final-drain"
                );
                const evaluation = evaluateCheckHostPayload(payload, entry.request.transport, entry.request.nodes);
                if (evaluation.done) {
                    const finalEvaluation = await recheckSinglePositive(entry, evaluation);
                    const probe = await checkRussiaReachabilityFromProbe(
                        entry.group.representative,
                        entry.url,
                        entry.group.representative.protocol || getProtocol(entry.group.representative.link || ""),
                        finalEvaluation.result
                    );
                    outcomes.set(entry.group.key, probe);
                    completed += 1;
                    finalDrainResolved += 1;
                    return;
                }
                nextPending.push(entry);
            } catch (error) {
                const status = Number(error?.status || 0);
                const transient =
                    status === 429 || status === 408 || status >= 500 ||
                    /aborted|timeout|timed out|fetch failed/i.test(String(error?.message || ""));
                if (transient) {
                    nextPending.push(entry);
                    return;
                }
                const probe = makeTimeoutProbe(
                    entry.group,
                    `Check-Host final result failed: ${error?.message || String(error)}`
                );
                probe.gatePending = true;
                probe.providersUnavailable = true;
                outcomes.set(entry.group.key, probe);
                completed += 1;
            }
        });

        deferredPendingRequests = nextPending;
        console.log(
            `RUSSIA COORDINATOR FINAL DRAIN: round=${finalDrainRound}; ` +
            `resolved=${finalDrainResolved}; pending=${deferredPendingRequests.length}; ` +
            `elapsed=${Math.round((Date.now() - finalDrainStartedAt) / 1000)}s/${Math.round(coordinatorFinalDrainMs / 1000)}s`
        );

        if (deferredPendingRequests.length && Date.now() - finalDrainStartedAt < coordinatorFinalDrainMs) {
            const remainingMs = coordinatorFinalDrainMs - (Date.now() - finalDrainStartedAt);
            await sleep(Math.min(coordinatorFinalPollMs, remainingMs));
        }
    }

    for (const entry of deferredPendingRequests) {
        diagnosticPendingRequests.push({
            endpointKey: entry.group.key,
            requestId: entry.request.requestId,
            transport: entry.request.transport,
            checkType: entry.request.checkType,
            batchStart: entry.batchStart,
            batchEnd: entry.batchEnd,
        });
        outcomes.set(
            entry.group.key,
            makeTimeoutProbe(
                entry.group,
                `Check-Host result remained unresolved after ${coordinatorPollRounds} bounded rounds + ${Math.round(coordinatorFinalDrainMs / 1000)}s final drain`
            )
        );
        completed += 1;
    }

    const elapsed = Date.now() - startedAt;
    console.log(
        `RUSSIA GATE COORDINATOR COMPLETE: endpoints=${endpointGroups.length}/${endpointGroups.length}; ` +
        `activeWindow=${activeWindow}; inFlightMax=${maxInFlight}; elapsed=${Math.round(elapsed / 1000)}s; ` +
        `rate=${(endpointGroups.length / Math.max(1, elapsed / 1000)).toFixed(2)}/s; ` +
        `apiCalls=${checkHostRateTelemetry.calls}; 429=${checkHostRateTelemetry.rateLimited429}; ` +
        `5xx=${checkHostRateTelemetry.serverErrors5xx}; timeouts=${checkHostRateTelemetry.requestTimeouts}; ` +
        `otherErrors=${checkHostRateTelemetry.otherErrors}; maxAdaptiveInterval=${checkHostRateTelemetry.maxIntervalMs}ms`
    );

    return {
        outcomes,
        elapsedMs: elapsed,
        fatalProviderError: null,
        createdRequests: endpointGroups.length - createFailures.length,
        createFailures: createFailures.length,
        unresolved: [...outcomes.values()].filter(value => value?.gatePending).length,
        finalDrain: {
            timeoutMs: coordinatorFinalDrainMs,
            pollMs: coordinatorFinalPollMs,
            rounds: finalDrainRound,
            resolved: finalDrainResolved,
            unresolved: deferredPendingRequests.length,
        },
        rateTelemetry: {
            calls: checkHostRateTelemetry.calls,
            rateLimited429: checkHostRateTelemetry.rateLimited429,
            serverErrors5xx: checkHostRateTelemetry.serverErrors5xx,
            requestTimeouts: checkHostRateTelemetry.requestTimeouts,
            otherErrors: checkHostRateTelemetry.otherErrors,
            maxIntervalMs: checkHostRateTelemetry.maxIntervalMs,
            events: checkHostRateTelemetry.events,
        },
        pendingRequests: diagnosticPendingRequests,
    };
}

async function checkRussiaReachabilityFromProbe(item, url, protocol, checkHost) {
    const transport = getTransportType(protocol);
    return {
        required: true,
        skipped: false,
        gatePassed: Boolean(checkHost.ok),
        gatePending: !checkHost.ok && Boolean(checkHost.unavailable || checkHost.inconclusive),
        anyReachable: Boolean(checkHost.ok),
        providersUnavailable: Boolean(checkHost.unavailable),
        transport,
        primaryChecker: getPrimaryCheckerEvidence(checkHost.results, transport),
        checkHost,
        minLatencyMs: Number(checkHost.minLatencyMs) > 0 ? Number(checkHost.minLatencyMs) : 0,
        checkedAt: Date.now()
    };
}

function russiaGateEndpointKey(item) {
    try {
        const url = new URL(String(item?.link || "").trim());
        const transport = getTransportType(getProtocol(item?.link || ""));
        return `${transport}|${url.hostname.toLowerCase()}|${Number(url.port || (transport === "udp" ? 443 : 443))}`;
    } catch {
        return `invalid|${fingerprintLink(String(item?.link || ""))}`;
    }
}

async function updateHealthHistory(results) {
    let state = {};
    try {
        state = JSON.parse(await fs.readFile(HEALTH_STATE_FILE, "utf8"));
    } catch {}

    const history =
        state.healthHistory && typeof state.healthHistory === "object"
            ? state.healthHistory
            : {};
    const now = Date.now();
    const WINDOW = 10;

    for (const result of results) {
        const link = String(result?.link || result?.item?.link || "").trim();
        if (!link) continue;

        const fingerprint = fingerprintLink(link);
        const previous = history[fingerprint] || {};
        const recentStatuses = Array.isArray(previous.recentStatuses)
            ? previous.recentStatuses.slice(-WINDOW + 1)
            : [];
        recentStatuses.push(result.ok ? "pass" : "fail");

        const recentPasses = recentStatuses.filter(status => status === "pass").length;
        const successRate = recentStatuses.length
            ? recentPasses / recentStatuses.length
            : 0;
        const recentFailures = recentStatuses.length - recentPasses;
        const consecutiveHealthyCycles = result.ok
            ? (Number(previous.consecutiveHealthyCycles) || 0) + 1
            : 0;
        const consecutiveFailures = result.ok
            ? 0
            : (Number(previous.consecutiveFailures) || 0) + 1;
        const stabilityScore =
            successRate * 0.60 +
            Math.min(consecutiveHealthyCycles / 3, 1) * 0.25 +
            (1 - (recentFailures / Math.max(recentStatuses.length, 1))) * 0.15;

        history[fingerprint] = {
            lastStatus: result.ok ? "pass" : "fail",
            consecutiveFailures,
            consecutiveHealthyCycles,
            successRate: Number(successRate.toFixed(4)),
            recentFailures,
            recentStatuses,
            stabilityScore: Number(stabilityScore.toFixed(4)),
            lastCheckedAt: now,
            lastPassedAt: result.ok ? now : (Number(previous.lastPassedAt) || 0),
            lastKbps: result.ok
                ? Number(result?.quality?.kbps) || 0
                : Number(previous.lastKbps) || Number(result?.quality?.kbps) || 0,
            lastBytes: result.ok
                ? Number(result?.quality?.bytes) || 0
                : Number(previous.lastBytes) || Number(result?.quality?.bytes) || 0,
            gamingEligible: Boolean(result?.gaming?.eligible),
            gamingScore: Number(result?.gaming?.score) || 0,
            lastMedianLatencyMs: result.ok
                ? Number(result?.connection?.medianMs || result?.gaming?.medianLatencyMs) || 0
                : Number(previous.lastMedianLatencyMs) || 0,
            lastServiceLatencyMs: result.ok
                ? Number(result?.updateConnectivity?.latencyMs) || 0
                : Number(previous.lastServiceLatencyMs) || 0,
            lastReason: result.ok
                ? ""
                : String(result.reason || "health check failed").slice(0, 500),
            quarantineUntil: result.ok ? 0 : now + 90 * 60 * 1000,
        };
    }

    for (const [fingerprint, entry] of Object.entries(history)) {
        const checkedAt = Number(entry?.lastCheckedAt) || 0;
        if (checkedAt && checkedAt < now - 14 * 24 * 60 * 60 * 1000) {
            delete history[fingerprint];
        }
    }

    state.healthHistory = history;
    await fs.writeFile(
        HEALTH_STATE_FILE,
        `${JSON.stringify(state, null, 2)}\n`,
        "utf8"
    );

    return history;
}

function canonicalEndpointKey(link) {
    try {
        const url = new URL(String(link || "").trim());
        const protocol = String(url.protocol || "").toLowerCase();
        const host = String(url.hostname || "").toLowerCase();
        const port = String(url.port || "").trim();
        return `${protocol}|${host}|${port}`;
    } catch {
        return String(link || "").trim().toLowerCase();
    }
}

function selectUpdateVpnPool(healthResults, history, limit = 10) {
    const eligible = healthResults.filter(result => {
        if (!result?.whiteList || !result?.linkFingerprint || !result?.link) {
            return false;
        }

        // LTE no longer runs UPDATE service/Yandex/connection checks. Its
        // publication gate is Russia Gate + exact-link Xray. Therefore a
        // successful LTE health result is sufficient here; historical
        // stability remains the main ranking signal.
        return result?.ok === true;
    });

    // Prefer the best-scoring variant for each physical endpoint. Different
    // fingerprints/SNI values on the same host:port are not useful as separate
    // UPDATE slots because they fail together when that underlying endpoint dies.
    const bestByEndpoint = new Map();

    const scoreFor = result => {
        const h = history[result.linkFingerprint] || {};
        const hasHistory = Boolean(
            Number(h.lastCheckedAt) ||
            Array.isArray(h.recentStatuses) && h.recentStatuses.length
        );

        // A first observation should be neutral rather than treated as a zero
        // quality server. The current pass still counts as one healthy cycle.
        const stability = hasHistory
            ? Number(h.stabilityScore) || 0
            : 0.75;
        const consecutive = hasHistory
            ? (Number(h.consecutiveHealthyCycles) || (result.ok ? 1 : 0))
            : 1;
        const successRate = hasHistory
            ? (Number(h.successRate) || (result.ok ? 1 : 0))
            : (result.ok ? 1 : 0);
        const recentFailures = hasHistory
            ? (Number(h.recentFailures) || 0)
            : 0;

        const serviceLatency = result?.whiteList
            ? (Number(h.lastServiceLatencyMs) || Infinity)
            : (Number(result?.updateConnectivity?.latencyMs) || Number(h.lastServiceLatencyMs) || Infinity);
        const speed =
            Number(result?.quality?.medianKbps ?? result?.quality?.kbps) ||
            Number(h.lastKbps) ||
            0;

        // UPDATE VPN is primarily about reliably reaching the service endpoint.
        // Service latency + historical stability dominate; speed is meaningful,
        // but deliberately remains secondary to connectivity and reliability.
        const stabilityPart = Math.max(0, Math.min(stability, 1)) * 0.30;
        const healthyPart = Math.min(consecutive / 3, 1) * 0.15;
        const successPart = Math.max(0, Math.min(successRate, 1)) * 0.10;
        const failurePart = Math.max(0, 1 - Math.min(recentFailures / 3, 1)) * 0.05;
        const serviceLatencyPart = Number.isFinite(serviceLatency)
            ? Math.max(0, 1 - Math.min(serviceLatency / 2500, 1)) * 0.30
            : 0;
        const speedPart = Math.min(
            Math.log1p(Math.max(speed, 0)) / Math.log1p(50000),
            1
        ) * 0.10;

        return stabilityPart +
            healthyPart +
            successPart +
            failurePart +
            serviceLatencyPart +
            speedPart;
    };

    for (const result of eligible) {
        const endpointKey = canonicalEndpointKey(result.link);
        const candidate = {
            result,
            score: scoreFor(result),
            endpointKey,
        };
        const existing = bestByEndpoint.get(endpointKey);
        if (!existing || candidate.score > existing.score) {
            bestByEndpoint.set(endpointKey, candidate);
        }
    }

    const selected = [...bestByEndpoint.values()]
        .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;

            const aLatency = Number(a.result?.updateConnectivity?.latencyMs) || Infinity;
            const bLatency = Number(b.result?.updateConnectivity?.latencyMs) || Infinity;
            if (aLatency !== bLatency) return aLatency - bLatency;

            const speed = resultSpeed(b.result) - resultSpeed(a.result);
            if (speed !== 0) return speed;

            return String(a.result.id).localeCompare(String(b.result.id));
        })
        .slice(0, limit);

    return selected.map(({ result, score, endpointKey }) => {
        const country =
            normalizeCountryName(result.country) ||
            extractWhiteListCountryFromRemarks(result.remarks) ||
            "Europe";
        const flag =
            flagForCountry(country) ||
            "🇪🇺";

        return {
            id: result.id,
            remarks: `${flag} 🏳️ LTE ${country}`.trim(),
            country,
            flag,
            whiteList: true,
        link: String(result.link || "").trim(),
        ...(result.configFile ? { configFile: result.configFile, sourceKind: result.sourceKind || "json" } : {}),
        score: Number(score.toFixed(6)),
        stabilityScore: Number((Number(history[result.linkFingerprint]?.stabilityScore) || (result.ok ? 0.75 : 0)).toFixed(4)),
        consecutiveHealthyCycles: Number(history[result.linkFingerprint]?.consecutiveHealthyCycles) || 1,
        successRate: Number(history[result.linkFingerprint]?.successRate) || 1,
        recentFailures: Number(history[result.linkFingerprint]?.recentFailures) || 0,
        serviceLatencyMs: Number(result?.updateConnectivity?.latencyMs) || Number(history[result.linkFingerprint]?.lastServiceLatencyMs) || 0,
            speedKbps: Number(resultSpeed(result)) || Number(history[result.linkFingerprint]?.lastKbps) || 0,
            currentHealth: Boolean(result.ok),
        };
    });
}
function getProtocol(link) {
    return String(link)
        .split("://")[0]
        .toLowerCase();
}

function tcpProbe(
    hostname,
    port
) {
    return new Promise(resolve => {
        const socket =
            net.createConnection({
                host:
                    hostname,

                port:
                    Number(port),

                timeout:
                    TCP_TIMEOUT_MS,
            });

        let settled =
            false;

        const finish =
            result => {
                if (settled) return;

                settled =
                    true;

                socket.destroy();
                resolve(result);
            };

        socket.once(
            "connect",
            () =>
                finish(true)
        );

        socket.once(
            "timeout",
            () =>
                finish(false)
        );

        socket.once(
            "error",
            () =>
                finish(false)
        );
    });
}

function buildXrayConfig(link, socksPort) {
    const server = parseLink(link);
    const outbound = buildOutbound(server, "proxy");

    return {
        log: { loglevel: "none" },
        inbounds: [
            {
                listen: "127.0.0.1",
                port: socksPort,
                protocol: "socks",
                settings: { udp: false },
                sniffing: { enabled: false },
                tag: "socks",
            },
        ],
        outbounds: [
            outbound,
            { protocol: "freedom", tag: "direct" },
            { protocol: "blackhole", tag: "block" },
        ],
    };
}

function getFreePort() {
    return new Promise(
        (resolve, reject) => {
            const server =
                net.createServer();

            server.once(
                "error",
                reject
            );

            server.listen(
                0,
                "127.0.0.1",
                () => {
                    const address =
                        server.address();

                    const port =
                        typeof address ===
                        "object" &&
                        address
                            ? address.port
                            : null;

                    server.close(
                        error => {
                            if (error) {
                                reject(error);
                                return;
                            }

                            resolve(
                                port
                            );
                        }
                    );
                }
            );
        }
    );
}

async function waitForPort(
    port,
    timeoutMs = XRAY_START_TIMEOUT_MS
) {
    const started =
        Date.now();

    while (
        Date.now() -
        started <
        timeoutMs
    ) {
        const available =
            await tcpProbe(
                "127.0.0.1",
                port
            );

        if (available) {
            return true;
        }

        await sleep(100);
    }

    return false;
}

async function startXray(link, { udp = false, startTimeoutMs = XRAY_START_TIMEOUT_MS } = {}) {
    const socksPort = await getFreePort();
    const tempDir = await fs.mkdtemp(
        path.join(
            os.tmpdir(),
            "source-xray-"
        )
    );
    const configPath = path.join(
        tempDir,
        "config.json"
    );

    const config = buildXrayConfig(
        link,
        socksPort,
        { udp }
    );

    await fs.writeFile(
        configPath,
        JSON.stringify(
            config,
            null,
            2
        ),
        "utf8"
    );

    let child = null;
    let stderr = "";
    let settled = false;

    const cleanup = async () => {
        if (child && !child.killed) {
            child.kill("SIGTERM");

            await new Promise(resolve => {
                const force = setTimeout(
                    () => {
                        try {
                            child.kill("SIGKILL");
                        } catch {}
                        resolve();
                    },
                    1000
                );

                child.once(
                    "exit",
                    () => {
                        clearTimeout(force);
                        resolve();
                    }
                );
            });
        }

        await fs.rm(
            tempDir,
            {
                recursive: true,
                force: true
            }
        );
    };

    try {
        child = spawn(
            XRAY_BIN,
            [
                "run",
                "-c",
                configPath
            ],
            {
                stdio: [
                    "ignore",
                    "ignore",
                    "pipe"
                ]
            }
        );

        child.stderr.on(
            "data",
            chunk => {
                stderr += String(chunk);
                if (stderr.length > 4000) {
                    stderr = stderr.slice(-4000);
                }
            }
        );

        const exitPromise = new Promise(resolve => {
            child.once(
                "error",
                error => {
                    if (settled) return;
                    settled = true;
                    resolve({
                        ok: false,
                        error:
                            error?.message ||
                            "failed to start xray"
                    });
                }
            );

            child.once(
                "exit",
                (code, signal) => {
                    if (settled) return;
                    settled = true;

                    const details = [
                        stderr.trim()
                            ? stderr.trim().replace(/\s+/g, " ").slice(0, 400)
                            : "",
                        code !== null
                            ? `exit=${code}`
                            : "",
                        signal
                            ? `signal=${signal}`
                            : "",
                    ].filter(Boolean).join(" | ") || "xray exited without diagnostics";

                    resolve({
                        ok: false,
                        error: details.slice(0, 500)
                    });
                }
            );
        });

        const started = await Promise.race([
            waitForPort(socksPort, startTimeoutMs).then(
                available => ({
                    ok: available
                })
            ),
            exitPromise
        ]);

        if (!started?.ok) {
            await cleanup();

            return {
                ok: false,
                error:
                    started?.error ||
                    "xray SOCKS port did not open"
            };
        }

        return {
            ok: true,
            socksPort,
            stop: cleanup
        };
    } catch (error) {
        await cleanup();

        return {
            ok: false,
            error:
                error?.message ||
                "xray startup error"
        };
    }
}

function runCurlOnce(
    socksPort,
    targetUrl
) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        const args = [
            "--silent",
            "--show-error",
            "--fail",
            "--connect-timeout",
            "4",
            "--max-time",
            String(Math.ceil(REQUEST_TIMEOUT_MS / 1000)),
            "--proxy",
            `socks5h://127.0.0.1:${socksPort}`,
            targetUrl,
            "--output",
            "/dev/null",
            "--write-out",
            "\n%{time_total}\n%{time_starttransfer}\n",
        ];

        const child = spawn("curl", args, {
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", chunk => {
            stdout += String(chunk);
        });

        child.stderr.on("data", chunk => {
            stderr += String(chunk);
        });

        const timeout = setTimeout(() => {
            child.kill("SIGKILL");
        }, REQUEST_TIMEOUT_MS);

        child.once("exit", code => {
            clearTimeout(timeout);

            const lines = stdout
                .trim()
                .split(/\r?\n/)
                .map(value => value.trim())
                .filter(Boolean);

            const totalSeconds = Number(lines.at(-2)) || 0;
            const firstByteSeconds = Number(lines.at(-1)) || 0;

            resolve({
                ok: code === 0,
                latencyMs: totalSeconds > 0
                    ? Math.round(totalSeconds * 1000)
                    : Math.max(Date.now() - startedAt, 0),
                firstByteMs: firstByteSeconds > 0
                    ? Math.round(firstByteSeconds * 1000)
                    : 0,
                error: stderr.trim().slice(0, 240)
            });
        });
    });
}

async function probeTargetOnceWithRetries(
    socksPort,
    targetUrl
) {
    const errors = [];
    let attempts = 0;

    for (
        let attempt = 1;
        attempt <= REQUEST_RETRIES;
        attempt += 1
    ) {
        attempts += 1;

        const result =
            await runCurlOnce(
                socksPort,
                targetUrl
            );

        if (result.ok) {
            return {
                ok:
                    true,
                targetUrl,
                latencyMs:
                    Number(result.latencyMs) || 0,
                firstByteMs:
                    Number(result.firstByteMs) || 0,
                attempts,
                error:
                    ""
            };
        }

        errors.push(
            `${targetUrl} attempt ${attempt}: ${result.error || "curl failed"}`
        );

        if (attempt < REQUEST_RETRIES) {
            await sleep(150);
        }
    }

    return {
        ok:
            false,
        targetUrl,
        latencyMs:
            0,
        attempts,
        error:
            errors.join("; ").slice(0, 1000)
    };
}


async function runIndependentCurlSpeedProvider(
    socksPort,
    provider
) {
    const urls = Array.isArray(provider.urls)
        ? provider.urls
        : [provider.url];

    const attempts = [];

    for (const targetUrl of urls) {
        const startedAt = Date.now();

        const result = await new Promise(resolve => {
            const args = [
                "--silent",
                "--show-error",
                "--connect-timeout",
                "5",
                "--max-time",
                String(Math.ceil(INDEPENDENT_SPEED_TIMEOUT_MS / 1000)),
                "--proxy",
                `socks5h://127.0.0.1:${socksPort}`,
                "--http1.1",
                "--location",
                "--output",
                "/dev/null",
                "--write-out",
                "%{http_code}\\n%{size_download}\\n%{time_total}\\n",
                targetUrl,
            ];

            const child = spawn("curl", args, {
                stdio: ["ignore", "pipe", "pipe"],
            });

            let stdout = "";
            let stderr = "";

            child.stdout.on("data", chunk => {
                stdout += String(chunk);
            });

            child.stderr.on("data", chunk => {
                stderr += String(chunk);
            });

            child.once("error", error => {
                resolve({
                    code: -1,
                    stdout,
                    stderr: error?.message || "curl spawn failed",
                    elapsedMs: Math.max(Date.now() - startedAt, 0),
                });
            });

            child.once("exit", code => {
                resolve({
                    code: Number(code),
                    stdout,
                    stderr,
                    elapsedMs: Math.max(Date.now() - startedAt, 0),
                });
            });
        });

        const lines = result.stdout
            .trim()
            .split(/\r?\n/)
            .map(value => value.trim());

        const httpCode = Number(lines[0] || 0) || 0;
        const bytes = Number(lines[1] || 0) || 0;
        const curlSeconds = Number(lines[2] || 0);
        const elapsedSeconds =
            Number.isFinite(curlSeconds) && curlSeconds > 0
                ? curlSeconds
                : Math.max(result.elapsedMs / 1000, 0.001);

        const kbps =
            bytes > 0
                ? (bytes / 1024) / elapsedSeconds
                : 0;

        const isHttpSuccess = httpCode >= 200 && httpCode < 400;
        const curlCompletedOrTimedOut =
            result.code === 0 || result.code === 28;
        const hasMeaningfulSample = bytes >= 256 * 1024;

        const ok =
            curlCompletedOrTimedOut &&
            isHttpSuccess &&
            hasMeaningfulSample &&
            kbps >= INDEPENDENT_SPEED_MIN_MEDIAN_KBPS;

        const error = ok
            ? ""
            : (
                result.stderr.trim() ||
                `provider failed: curl=${result.code}, HTTP=${httpCode || "?"}, ` +
                `${bytes} bytes, ${Math.round(kbps * 10) / 10} KB/s`
            ).slice(0, 500);

        const attempt = {
            provider: provider.id,
            label: provider.label,
            type: provider.type,
            ok,
            url: targetUrl,
            httpCode,
            bytes,
            elapsedMs: Math.round(elapsedSeconds * 1000),
            kbps: Math.round(kbps * 10) / 10,
            curlCode: result.code,
            error,
        };

        attempts.push(attempt);

        if (ok) {
            return {
                ...attempt,
                attempts: attempts.map(item => ({
                    url: item.url,
                    ok: Boolean(item.ok),
                    httpCode: Number(item.httpCode) || 0,
                    bytes: Number(item.bytes) || 0,
                    elapsedMs: Number(item.elapsedMs) || 0,
                    kbps: Number(item.kbps) || 0,
                    curlCode: Number(item.curlCode),
                    error: item.error || "",
                })),
            };
        }
    }

    const last = attempts.at(-1) || {
        provider: provider.id,
        label: provider.label,
        type: provider.type,
        ok: false,
        url: "",
        httpCode: 0,
        bytes: 0,
        elapsedMs: 0,
        kbps: 0,
        curlCode: -1,
        error: "no test URLs configured",
    };

    return {
        ...last,
        attempts: attempts.map(item => ({
            url: item.url,
            ok: Boolean(item.ok),
            httpCode: Number(item.httpCode) || 0,
            bytes: Number(item.bytes) || 0,
            elapsedMs: Number(item.elapsedMs) || 0,
            kbps: Number(item.kbps) || 0,
            curlCode: Number(item.curlCode),
            error: item.error || "",
        })),
    };
}

async function resolveMlabServiceUrlsViaSocks(
    socksPort
) {
    return mlabLocateLimiter(() => resolveMlabServiceUrlsViaSocksUnbounded(socksPort));
}

async function resolveMlabServiceUrlsViaSocksUnbounded(
    socksPort
) {
    const maxAttempts = 3;
    let lastError = "M-Lab Locate failed";

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const result = await new Promise(resolve => {
            const args = [
                "--silent",
                "--show-error",
                "--location",
                "--connect-timeout",
                String(Math.max(3, Math.ceil(MLAB_LOCATE_TIMEOUT_MS / 1000))),
                "--max-time",
                String(Math.max(5, Math.ceil(MLAB_LOCATE_TIMEOUT_MS / 1000))),
                "--proxy",
                `socks5h://127.0.0.1:${socksPort}`,
                "--http1.1",
                "--user-agent",
                "enter-config-healthcheck/1.2 (M-Lab ndt7)",
                "--header",
                "Accept: application/json",
                "--write-out",
                "\\n__M_LAB_HTTP_CODE__:%{http_code}\\n",
                MLAB_LOCATE_URL,
            ];

            const child = spawn("curl", args, {
                stdio: ["ignore", "pipe", "pipe"],
            });

            let stdout = "";
            let stderr = "";

            child.stdout.on("data", chunk => {
                stdout += String(chunk);
            });

            child.stderr.on("data", chunk => {
                stderr += String(chunk);
            });

            const timeout = setTimeout(() => {
                try {
                    child.kill("SIGTERM");
                } catch {}
            }, MLAB_LOCATE_TIMEOUT_MS + 1000);

            child.once("error", error => {
                clearTimeout(timeout);
                resolve({
                    code: -1,
                    stdout,
                    stderr: error?.message || "curl spawn failed",
                });
            });

            child.once("exit", code => {
                clearTimeout(timeout);
                resolve({ code: Number(code), stdout, stderr });
            });
        });

        const marker = "__M_LAB_HTTP_CODE__:";
        const markerIndex = result.stdout.lastIndexOf(marker);
        const httpCode = markerIndex >= 0
            ? Number(result.stdout.slice(markerIndex + marker.length).trim()) || 0
            : 0;
        const body = markerIndex >= 0
            ? result.stdout.slice(0, markerIndex).trim()
            : result.stdout.trim();

        if (httpCode === 204) {
            lastError = "M-Lab Locate returned 204 (no ndt7 capacity)";
        } else if (httpCode === 429) {
            lastError = "M-Lab Locate returned 429 (rate limited)";
        } else if (result.code !== 0 || httpCode < 200 || httpCode >= 300) {
            lastError = (
                result.stderr.trim() ||
                `M-Lab Locate HTTP ${httpCode || "?"}, curl ${result.code}`
            ).slice(0, 500);
        } else {
            try {
                const payload = JSON.parse(body);
                const results = Array.isArray(payload?.results)
                    ? payload.results
                    : [];
                const seen = new Set();
                const serviceUrls = [];

                for (const resultEntry of results) {
                    const urls = resultEntry?.urls || {};
                    const candidates = Object.entries(urls);

                    for (const [key, value] of candidates) {
                        const url = String(value || "").trim();
                        if (
                            url.startsWith("wss://") &&
                            (
                                key.includes("/ndt/v7/download") ||
                                url.includes("/ndt/v7/download")
                            ) &&
                            !seen.has(url)
                        ) {
                            seen.add(url);
                            serviceUrls.push({
                                serviceUrl: url,
                                machine: String(resultEntry?.machine || ""),
                            });
                        }
                    }

                    if (serviceUrls.length >= 4) break;
                }

                if (serviceUrls.length) {
                    return {
                        ok: true,
                        httpCode,
                        targets: serviceUrls,
                    };
                }

                lastError =
                    "M-Lab Locate returned no usable wss ndt7 download targets";
            } catch (error) {
                lastError =
                    `M-Lab Locate JSON parse failed: ${error?.message || error}`;
            }
        }

        if (attempt < maxAttempts) {
            const delayMs = httpCode === 429
                ? 1000 * attempt
                : 350 * attempt;
            await sleep(delayMs);
        }
    }

    return {
        ok: false,
        httpCode: 0,
        targets: [],
        error: lastError,
    };
}

async function runMlabSpeedProvider(
    socksPort
) {
    const startedAt = Date.now();
    const located = await resolveMlabServiceUrlsViaSocks(socksPort);

    if (!located.ok) {
        return {
            provider: "mlab",
            label: "M-Lab NDT7",
            type: "ndt7",
            ok: false,
            url: MLAB_LOCATE_URL,
            httpCode: located.httpCode || 0,
            bytes: 0,
            elapsedMs: Math.max(Date.now() - startedAt, 0),
            kbps: 0,
            error: located.error,
            server: "",
            attempts: [],
        };
    }

    const attempts = [];

    // M-Lab Locate can return several download services. The previous implementation
    // tried up to four targets sequentially, which could add multiple full speed-test
    // timeouts to every candidate. Two concurrent targets retain redundancy without
    // creating a long per-server tail.
    const targets = located.targets.slice(0, 2);
    const targetResults = [];
    const probeResults = await Promise.all(
        targets.map(async target => {
            const targetStartedAt = Date.now();
            const result = await new Promise(resolve => {
            const args = [
                MLAB_PROBE_SCRIPT,
                "--socks-port",
                String(socksPort),
                "--timeout",
                String(Math.ceil(INDEPENDENT_SPEED_TIMEOUT_MS / 1000)),
                "--service-url",
                target.serviceUrl,
            ];

            const child = spawn(PYTHON_BIN, args, {
                stdio: ["ignore", "pipe", "pipe"],
            });

            let stdout = "";
            let stderr = "";

            child.stdout.on("data", chunk => {
                stdout += String(chunk);
            });

            child.stderr.on("data", chunk => {
                stderr += String(chunk);
            });

            const timeout = setTimeout(() => {
                try {
                    child.kill("SIGTERM");
                } catch {}
            }, INDEPENDENT_SPEED_TIMEOUT_MS + 3500);

            child.once("error", error => {
                clearTimeout(timeout);
                resolve({
                    code: -1,
                    stdout,
                    stderr: error?.message || "probe spawn failed",
                });
            });

            child.once("exit", code => {
                clearTimeout(timeout);
                resolve({ code: Number(code), stdout, stderr });
            });
        });

        let payload = null;
        try {
            payload = JSON.parse(result.stdout.trim());
        } catch {}

        const kbps = Number(payload?.kbps) || 0;
        const bytes = Number(payload?.bytes) || 0;
        const elapsedMs = Number(payload?.elapsedMs) ||
            Math.max(Date.now() - targetStartedAt, 0);
        const ok =
            result.code === 0 &&
            payload?.ok === true &&
            bytes >= 256 * 1024 &&
            kbps >= INDEPENDENT_SPEED_MIN_MEDIAN_KBPS;

        const attempt = {
            provider: "mlab",
            label: "M-Lab NDT7",
            type: "ndt7",
            ok,
            url: target.serviceUrl,
            httpCode: Number(payload?.websocketCode) || (result.code === 0 ? 101 : 0),
            bytes,
            elapsedMs,
            kbps: Math.round(kbps * 10) / 10,
            server: payload?.server || target.machine || "",
            error: ok
                ? ""
                : (
                    payload?.error ||
                    result.stderr.trim() ||
                    `M-Lab target failed with exit code ${result.code}`
                ).slice(0, 500),
        };

        return attempt;
        })
    );

    attempts.push(...probeResults);

    const successfulAttempt = attempts.find(item => item?.ok);
    if (successfulAttempt) {
        return {
            ...successfulAttempt,
            attempts: attempts.map(item => ({
                url: item.url,
                server: item.server || "",
                ok: Boolean(item.ok),
                httpCode: Number(item.httpCode) || 0,
                bytes: Number(item.bytes) || 0,
                elapsedMs: Number(item.elapsedMs) || 0,
                kbps: Number(item.kbps) || 0,
                error: item.error || "",
            })),
        };
    }

    const last = attempts.at(-1) || {
        provider: "mlab",
        label: "M-Lab NDT7",
        type: "ndt7",
        ok: false,
        url: "",
        httpCode: located.httpCode || 0,
        bytes: 0,
        elapsedMs: Math.max(Date.now() - startedAt, 0),
        kbps: 0,
        server: "",
        error: "M-Lab returned no usable successful target",
    };

    return {
        ...last,
        attempts: attempts.map(item => ({
            url: item.url,
            server: item.server || "",
            ok: Boolean(item.ok),
            httpCode: Number(item.httpCode) || 0,
            bytes: Number(item.bytes) || 0,
            elapsedMs: Number(item.elapsedMs) || 0,
            kbps: Number(item.kbps) || 0,
            error: item.error || "",
        })),
    };
}


async function resolveYandexDownloadProbesViaSocks(
    socksPort
) {
    return yandexProbeLimiter(() => resolveYandexDownloadProbesViaSocksUnbounded(socksPort));
}

async function resolveYandexDownloadProbesViaSocksUnbounded(
    socksPort
) {
    const maxAttempts = 2;
    let lastError = "Yandex Internetometer get-probes failed";

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const startedAt = Date.now();

        const result = await new Promise(resolve => {
            const args = [
                "--silent",
                "--show-error",
                "--location",
                "--connect-timeout",
                "4",
                "--max-time",
                String(Math.ceil(YANDEX_PROBE_TIMEOUT_MS / 1000)),
                "--proxy",
                `socks5h://127.0.0.1:${socksPort}`,
                "--http1.1",
                "--user-agent",
                "enter-config-healthcheck/1.0 (Yandex Internetometer probe)",
                "--referer",
                "https://yandex.ru/internet/",
                "--header",
                "Accept: application/json",
                "--header",
                "Cache-Control: no-cache",
                "--header",
                "Accept-Encoding: identity",
                "--write-out",
                "\\n__YANDEX_HTTP_CODE__:%{http_code}\\n",
                `${YANDEX_PROBES_URL}?t=${Date.now()}`,
            ];

            const child = spawn("curl", args, {
                stdio: ["ignore", "pipe", "pipe"],
            });

            let stdout = "";
            let stderr = "";

            child.stdout.on("data", chunk => {
                stdout += String(chunk);
            });

            child.stderr.on("data", chunk => {
                stderr += String(chunk);
            });

            const timeout = setTimeout(() => {
                try {
                    child.kill("SIGTERM");
                } catch {}
            }, YANDEX_PROBE_TIMEOUT_MS + 1000);

            child.once("error", error => {
                clearTimeout(timeout);
                resolve({
                    code: -1,
                    stdout,
                    stderr: error?.message || "curl spawn failed",
                    elapsedMs: Math.max(Date.now() - startedAt, 0),
                });
            });

            child.once("exit", code => {
                clearTimeout(timeout);
                resolve({
                    code: Number(code),
                    stdout,
                    stderr,
                    elapsedMs: Math.max(Date.now() - startedAt, 0),
                });
            });
        });

        const marker = "__YANDEX_HTTP_CODE__:";
        const markerIndex = result.stdout.lastIndexOf(marker);
        const httpCode =
            markerIndex >= 0
                ? Number(
                    result.stdout
                        .slice(markerIndex + marker.length)
                        .trim()
                ) || 0
                : 0;

        const body =
            markerIndex >= 0
                ? result.stdout.slice(0, markerIndex).trim()
                : result.stdout.trim();

        if (result.code === 0 && httpCode >= 200 && httpCode < 300) {
            try {
                const payload = JSON.parse(body);
                const probes = Array.isArray(
                    payload?.download?.probes
                )
                    ? payload.download.probes
                    : [];

                const preferred = probes.filter(probe =>
                    /50mb/i.test(String(probe?.url || ""))
                );

                const ordered = [
                    ...preferred,
                    ...probes.filter(
                        probe =>
                            !preferred.includes(probe)
                    ),
                ];

                const targets = [];
                const seenHosts = new Set();

                for (const probe of ordered) {
                    const url = String(probe?.url || "").trim();

                    if (!/^https:\/\//i.test(url)) continue;

                    let parsed;
                    try {
                        parsed = new URL(url);
                    } catch {
                        continue;
                    }

                    const host = parsed.hostname.toLowerCase();

                    if (!host || seenHosts.has(host)) continue;

                    seenHosts.add(host);
                    targets.push({
                        url,
                        host,
                        size: Number(probe?.size) || 0,
                    });

                    if (targets.length >= 3) break;
                }

                if (targets.length > 0) {
                    return {
                        ok: true,
                        httpCode,
                        targets,
                        elapsedMs: Math.max(Date.now() - startedAt, 0),
                    };
                }

                lastError =
                    "Yandex get-probes returned no usable download probes";
            } catch (error) {
                lastError =
                    `Yandex get-probes JSON parse failed: ${
                        error?.message || error
                    }`;
            }
        } else if (httpCode === 429) {
            lastError = "Yandex get-probes HTTP 429 (rate limited)";
        } else {
            lastError = (
                result.stderr.trim() ||
                `Yandex get-probes HTTP ${httpCode || "?"}, curl ${result.code}`
            ).slice(0, 500);
        }

        if (attempt < maxAttempts) {
            await sleep(httpCode === 429 ? 1000 : 350);
        }
    }

    return {
        ok: false,
        httpCode: 0,
        targets: [],
        error: lastError,
    };
}

async function runYandexDownloadOnce(
    socksPort,
    targetUrl
) {
    const startedAt = Date.now();

    return new Promise(resolve => {
        const args = [
            "--silent",
            "--show-error",
            "--location",
            "--connect-timeout",
            "4",
            "--max-time",
            String(Math.ceil(YANDEX_PROBE_TIMEOUT_MS / 1000)),
            "--proxy",
            `socks5h://127.0.0.1:${socksPort}`,
            "--http1.1",
            "--user-agent",
            "enter-config-healthcheck/1.0 (Yandex Internetometer probe)",
            "--referer",
            "https://yandex.ru/internet/",
            "--header",
            "Cache-Control: no-cache",
            "--header",
            "Accept-Encoding: identity",
            "--output",
            "/dev/null",
            "--write-out",
            "%{http_code}\\n%{size_download}\\n%{time_total}\\n",
            `${targetUrl}${targetUrl.includes("?") ? "&" : "?"}rid=${crypto
                .randomBytes(8)
                .toString("hex")}`,
        ];

        const child = spawn("curl", args, {
            stdio: ["ignore", "pipe", "pipe"],
        });

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", chunk => {
            stdout += String(chunk);
        });

        child.stderr.on("data", chunk => {
            stderr += String(chunk);
        });

        child.once("error", error => {
            resolve({
                code: -1,
                stdout,
                stderr: error?.message || "curl spawn failed",
                elapsedMs: Math.max(Date.now() - startedAt, 0),
            });
        });

        child.once("exit", code => {
            resolve({
                code: Number(code),
                stdout,
                stderr,
                elapsedMs: Math.max(Date.now() - startedAt, 0),
            });
        });
    });
}

async function runYandexSpeedProvider(
    socksPort
) {
    const startedAt = Date.now();

    const located =
        await resolveYandexDownloadProbesViaSocks(
            socksPort
        );

    if (!located.ok) {
        return {
            provider: "yandex",
            label: "Yandex Internetometer",
            type: "yandex",
            ok: false,
            url: YANDEX_PROBES_URL,
            httpCode: located.httpCode || 0,
            bytes: 0,
            elapsedMs: Math.max(Date.now() - startedAt, 0),
            kbps: 0,
            server: "",
            targets: [],
            attempts: [],
            error: located.error,
        };
    }

    // Yandex's documented methodology measures several CDN nodes
    // concurrently and aggregates the received bytes over the test window.
    // Keep the same structure but use a short health-check window.
    const results = await Promise.all(
        located.targets.map(target =>
            runYandexDownloadOnce(
                socksPort,
                target.url
            )
        )
    );

    const attempts = [];
    let totalBytes = 0;
    let commonElapsedMs = 0;

    located.targets.forEach((target, index) => {
        const result = results[index];

        const lines =
            result.stdout
                .trim()
                .split(/\r?\n/)
                .map(value => value.trim());

        const httpCode =
            Number(lines[0] || 0) || 0;

        const bytes =
            Number(lines[1] || 0) || 0;

        const curlSeconds =
            Number(lines[2] || 0);

        const elapsedMs =
            Math.max(
                curlSeconds > 0
                    ? curlSeconds * 1000
                    : result.elapsedMs,
                1
            );

        const kbps =
            bytes > 0
                ? (bytes / 1024) /
                    (elapsedMs / 1000)
                : 0;

        const isHttpSuccess =
            httpCode >= 200 && httpCode < 400;

        const meaningful =
            bytes >= 256 * 1024;

        const completedOrTimedOut =
            result.code === 0 || result.code === 28;

        const ok =
            completedOrTimedOut &&
            isHttpSuccess &&
            meaningful &&
            kbps >= INDEPENDENT_SPEED_MIN_MEDIAN_KBPS;

        totalBytes += bytes;
        commonElapsedMs = Math.max(
            commonElapsedMs,
            elapsedMs
        );

        attempts.push({
            provider: "yandex",
            label: "Yandex Internetometer",
            type: "yandex",
            ok,
            url: target.url,
            server: target.host,
            httpCode,
            bytes,
            elapsedMs: Math.round(elapsedMs),
            kbps: Math.round(kbps * 10) / 10,
            curlCode: result.code,
            error: ok
                ? ""
                : (
                    result.stderr.trim() ||
                    `Yandex probe failed: curl=${result.code}, ` +
                    `HTTP=${httpCode || "?"}, ` +
                    `${bytes} bytes, ` +
                    `${Math.round(kbps * 10) / 10} KB/s`
                ).slice(0, 500),
        });
    });

    const successful = attempts.filter(
        attempt => attempt.ok
    );

    // Treat the Yandex CDN set as one provider. Aggregate bytes from all
    // selected CDN nodes over the same wall-clock measurement window.
    const aggregateKbps =
        totalBytes > 0 && commonElapsedMs > 0
            ? (totalBytes / 1024) /
                (commonElapsedMs / 1000)
            : 0;

    const ok =
        successful.length > 0 &&
        aggregateKbps >=
            INDEPENDENT_SPEED_MIN_MEDIAN_KBPS;

    return {
        provider: "yandex",
        label: "Yandex Internetometer",
        type: "yandex",
        ok,
        url: YANDEX_PROBES_URL,
        httpCode: successful.length
            ? 200
            : (attempts[0]?.httpCode || 0),
        bytes: totalBytes,
        elapsedMs: Math.round(commonElapsedMs),
        kbps:
            Math.round(aggregateKbps * 10) / 10,
        server: successful
            .map(item => item.server)
            .join(", "),
        targets: located.targets.map(item => item.url),
        attempts,
        error: ok
            ? ""
            : (
                "Yandex Internetometer speed check failed; " +
                `${successful.length}/${attempts.length} CDN probes ` +
                `passed, aggregate ${Math.round(aggregateKbps * 10) / 10} KB/s`
            ).slice(0, 500),
    };
}

async function runIndependentSpeedCheck(
    socksPort
) {
    // Run the independent providers in parallel for each candidate. This keeps
    // the wall-clock cost bounded while the global limiter prevents the full
    // health run from exploding into too many simultaneous upstream requests.
    const providers = new Array(INDEPENDENT_SPEED_PROVIDERS.length);
    let nextIndex = 0;

    async function worker() {
        while (true) {
            const index = nextIndex++;
            if (index >= INDEPENDENT_SPEED_PROVIDERS.length) return;

            const provider = INDEPENDENT_SPEED_PROVIDERS[index];
            try {
                const result = await speedProviderLimiter(async () => {
                    if (provider.type === "ndt7") {
                        return runMlabSpeedProvider(socksPort);
                    } else if (provider.type === "yandex") {
                        return runYandexSpeedProvider(socksPort);
                    }
                    return runIndependentCurlSpeedProvider(socksPort, provider);
                });
                providers[index] = result;
            } catch (error) {
                providers[index] = {
                    provider: provider.id,
                    label: provider.label,
                    type: provider.type,
                    ok: false,
                    kbps: 0,
                    bytes: 0,
                    elapsedMs: 0,
                    error: error?.message || "provider error",
                    attempts: [],
                };
            }
        }
    }

    await Promise.all(
        Array.from(
            {
                length: Math.min(
                    SPEED_PROVIDER_CONCURRENCY,
                    INDEPENDENT_SPEED_PROVIDERS.length
                )
            },
            () => worker()
        )
    );

    const orderedProviders = providers.filter(Boolean);

    const successful = orderedProviders.filter(
        provider => provider?.ok && Number.isFinite(Number(provider.kbps))
    );

    const speeds = successful.map(provider => Number(provider.kbps));
    const medianKbps = speeds.length ? median(speeds) : 0;

    const requiredProviderFailures = [...REQUIRED_SPEED_PROVIDER_IDS].filter(
        providerId => !successful.some(
            provider => String(provider.provider).toLowerCase() === providerId
        )
    );

    const ok =
        successful.length >= INDEPENDENT_SPEED_PROVIDER_MIN_PASSES &&
        requiredProviderFailures.length === 0 &&
        medianKbps >= INDEPENDENT_SPEED_MIN_MEDIAN_KBPS;

    const maxKbps = speeds.length ? Math.max(...speeds) : 0;
    const minKbps = speeds.length ? Math.min(...speeds) : 0;

    return {
        ok,
        providerCount: orderedProviders.length,
        requiredProviders: INDEPENDENT_SPEED_PROVIDER_MIN_PASSES,
        passedCount: successful.length,
        failedCount: orderedProviders.length - successful.length,
        medianKbps: Math.round(medianKbps * 10) / 10,
        minKbps: Math.round(minKbps * 10) / 10,
        maxKbps: Math.round(maxKbps * 10) / 10,
        kbps: Math.round(medianKbps * 10) / 10,
        bytes: successful.length
            ? Math.round(successful.reduce((sum, provider) => sum + (Number(provider.bytes) || 0), 0) / successful.length)
            : 0,
        probes: orderedProviders,
        providers: orderedProviders.map(provider => ({
            provider: provider.provider,
            label: provider.label,
            ok: Boolean(provider.ok),
            kbps: Number(provider.kbps) || 0,
            bytes: Number(provider.bytes) || 0,
            elapsedMs: Number(provider.elapsedMs) || 0,
            httpCode: Number(provider.httpCode) || 0,
            server: provider.server || "",
            error: provider.error || "",
            attempts: Array.isArray(provider.attempts) ? provider.attempts : []
        })),
        error: ok
            ? ""
            : (
                `independent speed check failed: ${successful.length}/${orderedProviders.length} providers passed; ` +
                `median ${Math.round(medianKbps * 10) / 10} KB/s ` +
                `(minimum ${INDEPENDENT_SPEED_MIN_MEDIAN_KBPS} KB/s)` +
                (requiredProviderFailures.length
                    ? `; required providers failed: ${requiredProviderFailures.join(", ")}`
                    : "")
            )
    };
}


function median(values) {
    const sorted =
        values
            .filter(Number.isFinite)
            .sort((a, b) => a - b);

    if (!sorted.length) return 0;

    const middle =
        Math.floor(sorted.length / 2);

    return sorted.length % 2
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2;
}

function connectionMetrics(remote = [], { whiteList = false } = {}) {
    const successful = (Array.isArray(remote) ? remote : [])
        .filter(item => item?.ok && Number.isFinite(Number(item.latencyMs)))
        .map(item => Number(item.latencyMs));

    if (!successful.length) {
        return {
            medianMs: 0,
            maxMs: Infinity,
            samples: [],
            eligible: false,
        };
    }

    const medianLimit = whiteList
        ? WHITE_LIST_CONNECTION_TIME_MAX_MEDIAN_MS
        : CONNECTION_TIME_MAX_MEDIAN_MS;
    const singleLimit = whiteList
        ? WHITE_LIST_CONNECTION_TIME_MAX_SINGLE_MS
        : CONNECTION_TIME_MAX_SINGLE_MS;

    return {
        medianMs: Math.round(median(successful)),
        maxMs: Math.round(Math.max(...successful)),
        samples: successful.map(value => Math.round(value)),
        eligible: successful.length >= HEALTH_MIN_TARGET_PASSES &&
            median(successful) <= medianLimit &&
            Math.max(...successful) <= singleLimit,
        limits: {
            medianMs: medianLimit,
            singleMs: singleLimit,
        },
    };
}

function standardDeviation(values) {
    const normalized =
        values.filter(Number.isFinite);

    if (normalized.length < 2) return 0;

    const mean =
        normalized.reduce(
            (sum, value) => sum + value,
            0
        ) / normalized.length;

    const variance =
        normalized.reduce(
            (sum, value) =>
                sum + Math.pow(value - mean, 2),
            0
        ) / normalized.length;

    return Math.sqrt(variance);
}


function directTcpLatencyProbe(
    hostname,
    port,
    timeoutMs = TCP_TIMEOUT_MS
) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        const socket = net.createConnection({
            host: hostname,
            port: Number(port),
            timeout: timeoutMs,
        });

        let settled = false;

        const finish = result => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(result);
        };

        socket.once("connect", () => {
            finish({
                ok: true,
                latencyMs: Math.max(Date.now() - startedAt, 0),
            });
        });

        socket.once("timeout", () => {
            finish({
                ok: false,
                latencyMs: 0,
                error: "TCP latency probe timeout",
            });
        });

        socket.once("error", error => {
            finish({
                ok: false,
                latencyMs: 0,
                error: error?.message || "TCP latency probe failed",
            });
        });
    });
}

async function measureGamingLatency(link, connectionFallback = null) {
    let server;

    try {
        server = parseLink(link);
    } catch (error) {
        return {
            ok: false,
            samples: [],
            medianLatencyMs: 0,
            maxLatencyMs: Infinity,
            latencySpreadMs: Infinity,
            latencyStdDevMs: Infinity,
            error: error?.message || "unable to parse server link",
        };
    }

    const protocol = String(server?.protocol || "").toLowerCase();

    // Gaming latency must represent the endpoint's actual network reachability.
    // Keep the ordinary health probes unchanged; this is an additional metric
    // used only after a candidate has already passed health + quality.
    if (!server?.address || !server?.port) {
        return {
            ok: false,
            samples: [],
            medianLatencyMs: 0,
            maxLatencyMs: Infinity,
            latencySpreadMs: Infinity,
            latencyStdDevMs: Infinity,
            error: "missing endpoint address/port",
        };
    }

    // Hysteria/Hysteria2 are UDP/QUIC transports, so a direct TCP handshake
    // to the endpoint is not a valid gaming metric. For these protocols use the
    // already measured effective connection latency through the running Xray
    // tunnel instead. This keeps Hysteria eligible without pretending its UDP
    // endpoint speaks TCP.
    if (protocol === "hysteria2" || protocol === "hysteria") {
        const samples = Array.isArray(connectionFallback?.samples)
            ? connectionFallback.samples
                .map(value => Number(value))
                .filter(Number.isFinite)
            : [];

        if (!samples.length) {
            return {
                ok: false,
                samples: [],
                medianLatencyMs: 0,
                maxLatencyMs: Infinity,
                latencySpreadMs: Infinity,
                latencyStdDevMs: Infinity,
                error: "no effective connection latency samples available for Hysteria",
            };
        }

        const medianLatencyMs = median(samples);
        const maxLatencyMs = Math.max(...samples);
        const minLatencyMs = Math.min(...samples);

        return {
            ok: true,
            samples,
            medianLatencyMs: Math.round(medianLatencyMs),
            maxLatencyMs: Math.round(maxLatencyMs),
            latencySpreadMs: Math.round(maxLatencyMs - minLatencyMs),
            latencyStdDevMs: standardDeviation(samples),
            error: "",
            source: "effective-xray-connection",
        };
    }

    // The three samples are independent TCP handshakes. Run them concurrently
    // so gaming eligibility keeps the same three-sample methodology without
    // adding ~2x sequential timeout/handshake wall time per server.
    const probeResults = await Promise.all(
        Array.from({ length: 3 }, () =>
            directTcpLatencyProbe(
                server.address,
                server.port,
                TCP_TIMEOUT_MS
            )
        )
    );

    const samples = probeResults
        .filter(result => result?.ok)
        .map(result => Number(result.latencyMs));

    const errors = probeResults
        .map((result, index) =>
            result?.ok
                ? ""
                : `probe ${index + 1}: ${result?.error || "failed"}`
        )
        .filter(Boolean);

    const finite = samples.filter(Number.isFinite);

    if (finite.length !== 3) {
        return {
            ok: false,
            samples: finite,
            medianLatencyMs: finite.length ? median(finite) : 0,
            maxLatencyMs: finite.length ? Math.max(...finite) : Infinity,
            latencySpreadMs: finite.length
                ? Math.max(...finite) - Math.min(...finite)
                : Infinity,
            latencyStdDevMs: standardDeviation(finite),
            error: errors.join("; ").slice(0, 500) || "not all latency probes passed",
        };
    }

    return {
        ok: true,
        samples: finite,
        medianLatencyMs: median(finite),
        maxLatencyMs: Math.max(...finite),
        latencySpreadMs: Math.max(...finite) - Math.min(...finite),
        latencyStdDevMs: standardDeviation(finite),
        error: "",
    };
}

function getGamingMetrics(
    remote,
    quality,
    gamingLatency
) {
    const latencies =
        Array.isArray(gamingLatency?.samples)
            ? gamingLatency.samples.filter(Number.isFinite)
            : [];

    const medianLatencyMs =
        Number.isFinite(Number(gamingLatency?.medianLatencyMs))
            ? Number(gamingLatency.medianLatencyMs)
            : median(latencies);

    const maxLatencyMs =
        Number.isFinite(Number(gamingLatency?.maxLatencyMs))
            ? Number(gamingLatency.maxLatencyMs)
            : (latencies.length ? Math.max(...latencies) : Infinity);

    const latencySpreadMs =
        Number.isFinite(Number(gamingLatency?.latencySpreadMs))
            ? Number(gamingLatency.latencySpreadMs)
            : (
                latencies.length
                    ? Math.max(...latencies) - Math.min(...latencies)
                    : Infinity
            );

    const latencyStdDevMs =
        Number.isFinite(Number(gamingLatency?.latencyStdDevMs))
            ? Number(gamingLatency.latencyStdDevMs)
            : standardDeviation(latencies);

    const qualityPassed =
        Number(quality?.passedCount) || 0;

    const enoughIndependentSpeedProviders =
        qualityPassed >= GAMING_MIN_QUALITY_PASSES &&
        Number(quality?.kbps) >= GAMING_MIN_KBPS;

    const enoughBackupSpeedProviders =
        qualityPassed >= GAMING_BACKUP_MIN_QUALITY_PASSES &&
        Number(quality?.kbps) >= GAMING_MIN_KBPS;

    const validLatency =
        gamingLatency?.ok === true &&
        latencies.length === 3;

    const eligible =
        enoughIndependentSpeedProviders &&
        validLatency &&
        maxLatencyMs <= GAMING_MAX_LATENCY_MS &&
        latencySpreadMs <= GAMING_MAX_LATENCY_SPREAD_MS;

    const backupEligible =
        enoughBackupSpeedProviders &&
        validLatency &&
        maxLatencyMs <= GAMING_BACKUP_MAX_LATENCY_MS &&
        latencySpreadMs <= GAMING_BACKUP_MAX_LATENCY_SPREAD_MS;

    const tier = eligible
        ? 1
        : backupEligible
            ? 2
            : 0;

    const speedScore =
        Math.min(
            25,
            (Number(quality?.kbps) / Math.max(GAMING_MIN_KBPS, 1)) * 25
        );

    const latencyScore =
        Math.max(
            0,
            50 * (
                1 -
                Math.min(
                    medianLatencyMs / Math.max(GAMING_MAX_LATENCY_MS, 1),
                    1
                )
            )
        );

    const stabilityScore =
        enoughIndependentSpeedProviders &&
        latencies.length === 3
            ? Math.min(
                25,
                (qualityPassed /
                    Math.max(
                        GAMING_BASE_SPEED_PROVIDER_COUNT,
                        1
                    )) * 25
            )
            : 0;

    return {
        eligible,
        backupEligible,
        tier,
        medianLatencyMs:
            Number.isFinite(medianLatencyMs)
                ? Math.round(medianLatencyMs)
                : 0,
        maxLatencyMs:
            Number.isFinite(maxLatencyMs)
                ? Math.round(maxLatencyMs)
                : 0,
        latencySpreadMs:
            Number.isFinite(latencySpreadMs)
                ? Math.round(latencySpreadMs)
                : 0,
        latencyStdDevMs:
            Number.isFinite(latencyStdDevMs)
                ? Math.round(latencyStdDevMs * 10) / 10
                : 0,
        latencySamples:
            latencies.map(value => Math.round(value)),
        speedScore:
            Math.round(speedScore * 10) / 10,
        latencyScore:
            Math.round(latencyScore * 10) / 10,
        stabilityScore,
        score:
            Math.round(
                (
                    speedScore +
                    latencyScore +
                    stabilityScore
                ) * 10
            ) / 10,
    };
}

async function readGamingAssignments() {
    try {
        const text =
            await fs.readFile(
                GAMING_STATE_FILE,
                "utf8"
            );

        const parsed =
            JSON.parse(text);

        return Array.isArray(parsed)
            ? parsed
            : [];
    } catch {
        return [];
    }
}

async function writeGamingAssignments(
    assignments
) {
    await fs.writeFile(
        GAMING_STATE_FILE,
        `${JSON.stringify(assignments, null, 2)}\n`,
        "utf8"
    );
}

function buildCountryHealthPool(
    healthResults,
    whiteListOnly = false,
    includeAllCountries = false
) {
    const groups = new Map();

    for (const result of healthResults) {
        if (!result.ok || result?.russiaProbe?.gatePassed !== true) continue;
        if (Boolean(result.whiteList) !== Boolean(whiteListOnly)) continue;
        if (!result.country) continue;

        const bucket = groups.get(result.country) || [];
        bucket.push(result);
        groups.set(result.country, bucket);
    }

    const rankPercentile = (value, values, higherIsBetter = true) => {
        const finite = values.filter(Number.isFinite);
        if (!finite.length || !Number.isFinite(value)) return 0;
        if (finite.length === 1) return 1;
        const noWorseCount = finite.reduce(
            (count, candidate) => count + (higherIsBetter ? candidate <= value : candidate >= value),
            0
        );
        return noWorseCount / finite.length;
    };

    const entries = [...groups.entries()]
        .map(([country, members]) => {
            const speedValues = members
                .map(item => Number(item.quality?.kbps) || 0)
                .filter(Number.isFinite);
            const providerValues = members
                .map(item => Number(item.quality?.passedCount) || 0)
                .filter(Number.isFinite);
            const latencyValues = members
                .map(item => Number(item.connection?.medianMs))
                .filter(value => Number.isFinite(value) && value > 0);

            const priorityScores = new Map();
            for (const item of members) {
                const speed = Number(item.quality?.kbps) || 0;
                const providers = Number(item.quality?.passedCount) || 0;
                const latency = Number(item.connection?.medianMs);
                const baseScore =
                    rankPercentile(speed, speedValues, true) * 0.65 +
                    rankPercentile(providers, providerValues, true) * 0.20 +
                    rankPercentile(latency, latencyValues, false) * 0.15;
                priorityScores.set(item, baseScore);
            }

            const sorted = [...members].sort((a, b) => {
                const priorityDifference = (priorityScores.get(b) || 0) - (priorityScores.get(a) || 0);
                if (Math.abs(priorityDifference) > 1e-9) return priorityDifference;

                const aSpeed = Number(a.quality?.kbps) || 0;
                const bSpeed = Number(b.quality?.kbps) || 0;
                if (aSpeed !== bSpeed) return bSpeed - aSpeed;

                const aProviders = Number(a.quality?.passedCount) || 0;
                const bProviders = Number(b.quality?.passedCount) || 0;
                if (aProviders !== bProviders) return bProviders - aProviders;

                const aConnection = Number(a.connection?.medianMs) || Infinity;
                const bConnection = Number(b.connection?.medianMs) || Infinity;
                if (aConnection !== bConnection) return aConnection - bConnection;

                const aLatency = Number(a.gaming?.medianLatencyMs) || Infinity;
                const bLatency = Number(b.gaming?.medianLatencyMs) || Infinity;
                return aLatency - bLatency;
            });

            // Regular countries publish at most the three best healthy members.
            // LTE remains uncapped. Reachability has already been decided by
            // the shared strict Russia Gate before this health-pool stage.
            const top = whiteListOnly ? sorted : sorted.slice(0, COUNTRY_POOL_SIZE);

            const speeds = top
                .map(item => Number(item.quality?.kbps))
                .filter(Number.isFinite)
                .sort((a, b) => b - a);
            const bestSpeed = speeds[0] || 0;
            const secondSpeed = speeds[1] || 0;
            const thirdSpeed = speeds[2] || 0;
            const countryScore =
                bestSpeed * 0.50 +
                secondSpeed * 0.25 +
                thirdSpeed * 0.15 +
                speeds.length * 10;
            return {
                country,
                members: top,
                whiteList: Boolean(whiteListOnly),
                countryScore: Math.round(countryScore * 10) / 10,
                bestSpeed: Math.round(bestSpeed * 10) / 10,
                goodServerCount: speeds.length,
            };
        })
        .filter(Boolean);

    const countryScores = entries.map(entry => Number(entry.countryScore) || 0);
    entries.sort((a, b) => {
        // Ordinary locations keep the established fixed country order.
        if (!whiteListOnly) {
            const aRank = REGULAR_COUNTRY_RANK.get(String(a.country || "").trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
            const bRank = REGULAR_COUNTRY_RANK.get(String(b.country || "").trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
            if (aRank !== bRank) return aRank - bRank;
            return b.countryScore - a.countryScore;
        }

        return rankPercentile(b.countryScore, countryScores, true) -
            rankPercentile(a.countryScore, countryScores, true) || b.countryScore - a.countryScore;
    });

    if (!whiteListOnly) {
        if (includeAllCountries) return entries;

        const fallbackOnly = entries.filter(entry =>
            FALLBACK_ONLY_COUNTRIES.has(String(entry.country || "").trim().toLowerCase())
        );
        const visible = entries.filter(entry =>
            !FALLBACK_ONLY_COUNTRIES.has(String(entry.country || "").trim().toLowerCase())
        ).slice(0, MAX_VISIBLE_COUNTRIES);
        // Keep failover-only pools in the generated index without consuming
        // one of the user's visible country slots.
        return [...visible, ...fallbackOnly];
    }
    return includeAllCountries ? entries : entries.slice(0, MAX_VISIBLE_COUNTRIES);
}

function assertFeaturedCountryPartition(featured, ordinaryCountries) {
    const owners = new Map();

    const register = (country, category) => {
        const key = String(country || "").trim().toLowerCase();
        if (!key) return;

        const existing = owners.get(key);
        if (existing && existing !== category) {
            throw new Error(
                `Featured country partition conflict: ${country} assigned to both ${existing} and ${category}`
            );
        }
        owners.set(key, category);
    };

    for (const item of Array.isArray(featured?.fast) ? featured.fast : []) {
        register(item?.country, "fast");
    }

    for (const item of Array.isArray(featured?.gaming) ? featured.gaming : []) {
        register(item?.country, "gaming");
    }

    for (const country of Array.isArray(ordinaryCountries) ? ordinaryCountries : []) {
        register(country?.country, "ordinary");
    }
}


function sanitizeId(
    value
) {
    return String(value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function extractFlag(
    remarks = ""
) {
    return String(remarks).match(
        /[\u{1F1E6}-\u{1F1FF}]{2}/u
    )?.[0] || "";
}


function resultSpeed(result) {
    return Number(result?.quality?.medianKbps ?? result?.quality?.kbps) || 0;
}

function resultConnectionMs(result) {
    return Number(result?.connection?.medianMs) || Infinity;
}

function percentileRank(value, values, { ascending = true } = {}) {
    const finite = values
        .filter(Number.isFinite)
        .slice();

    if (!finite.length || !Number.isFinite(value)) return 0;
    if (finite.length === 1) return 1;

    // Percentile is expressed as "how much of the population is no better
    // than this value". For a higher-is-better metric (speed), more values
    // must be <= the candidate. For a lower-is-better metric (latency), more
    // values must be >= the candidate. The previous implementation inverted
    // this relationship and could promote slower servers into Fast.
    const noBetterCount = finite.reduce(
        (count, candidate) =>
            count + (ascending
                ? (candidate >= value ? 1 : 0)
                : (candidate <= value ? 1 : 0)),
        0
    );

    return noBetterCount / finite.length;
}

function selectFeaturedFastServers(results, limit = FAST_TOP_N, allowedCountries = FEATURED_COUNTRIES) {
    const candidates = results.filter(result =>
        result.ok &&
        !result.whiteList &&
        result.country &&
        result.connection?.eligible === true &&
        Number.isFinite(resultSpeed(result)) &&
        resultSpeed(result) > 0 &&
        Number.isFinite(Number(result?.connection?.medianMs)) &&
        Number(result.connection.medianMs) > 0
    );

    const speedValues = candidates.map(result => resultSpeed(result));
    const connectionValues = candidates.map(result => resultConnectionMs(result));

    const ranked = candidates
        .map(result => {
            const speedScore = percentileRank(resultSpeed(result), speedValues, { ascending: false });
            const connectionScore = percentileRank(resultConnectionMs(result), connectionValues, { ascending: true });
            // Fast is a balance of throughput and real effective connection time.
            // Gaming latency is deliberately excluded from this score.
            const fastScore = (speedScore * 0.65) + (connectionScore * 0.35);
            return { result, fastScore, speedScore, connectionScore };
        })
        .sort((a, b) => {
            const scoreDiff = b.fastScore - a.fastScore;
            if (scoreDiff !== 0) return scoreDiff;

            const speedDiff = resultSpeed(b.result) - resultSpeed(a.result);
            if (speedDiff !== 0) return speedDiff;

            const connectionDiff = resultConnectionMs(a.result) - resultConnectionMs(b.result);
            if (connectionDiff !== 0) return connectionDiff;

            return String(a.result.linkFingerprint || a.result.link || '')
                .localeCompare(String(b.result.linkFingerprint || b.result.link || ''));
        });

    // At most three distinct countries can participate in the Fast trio.
    // Fast is a location feature: one physical server per selected country.
    const selected = [];
    const selectedKeys = new Set();
    const selectedCountries = new Set();

    for (const row of ranked) {
        const result = row.result;
        const key = String(result.linkFingerprint || result.link || '');
        if (!key || selectedKeys.has(key)) continue;

        const country = String(result.country || '').trim();
        if (!country) continue;
        const countryKey = country.toLowerCase();
        if (!allowedCountries.has(countryKey)) continue;

        // Fast is a location feature: one physical server per selected country.
        if (selectedCountries.has(countryKey)) continue;

        selectedCountries.add(countryKey);
        selectedKeys.add(key);
        selected.push(result);

        if (selected.length >= limit) break;
    }

    return selected;
}

function selectFeaturedGamingServers(
    results,
    excludedCountries = new Set(),
    limit = GAMING_TOP_N,
    allowedCountries = FEATURED_COUNTRIES
) {
    const maxServers = Math.max(0, Number(limit) || 0);
    if (maxServers === 0) return [];

    const candidates = results
        .filter(
            result =>
                result.ok &&
                !result.whiteList &&
                result.country &&
                // Featured Gaming is intentionally strict: only the primary
                // Tier-1 gaming class is eligible. Tier-2 remains diagnostic
                // data but is never promoted merely to fill the target.
                Number(result.gaming?.tier || 0) === 1
        );

    const excluded = new Set(
        [...excludedCountries].map(country =>
            String(country).trim().toLowerCase()
        )
    );

    const groups = new Map();
    for (const result of candidates) {
        const country = String(result.country || "").trim();
        const key = country.toLowerCase();
        if (!country || excluded.has(key) || !allowedCountries.has(key)) continue;

        const bucket = groups.get(key) || { country, members: [] };
        bucket.members.push(result);
        groups.set(key, bucket);
    }

    const rankedCountries = [...groups.values()]
        .map(group => {
            const sorted = group.members.slice().sort((a, b) => {
                const tierDiff =
                    (Number(a.gaming?.tier) || 9) -
                    (Number(b.gaming?.tier) || 9);
                if (tierDiff) return tierDiff;

                const scoreDiff =
                    (Number(b.gaming?.score) || 0) -
                    (Number(a.gaming?.score) || 0);
                if (scoreDiff) return scoreDiff;

                return resultSpeed(b) - resultSpeed(a);
            });

            // Only Tier-1 candidates reach this function, so the first ranked
            // member is the strict primary Gaming node for this country.
            const primary = sorted[0];
            if (!primary) return null;

            return {
                country: group.country,
                primary,
            };
        })
        .filter(Boolean)
        .sort((a, b) => {
            const scoreDiff =
                (Number(b.primary?.gaming?.score) || 0) -
                (Number(a.primary?.gaming?.score) || 0);
            if (scoreDiff) return scoreDiff;

            return resultSpeed(b.primary) - resultSpeed(a.primary);
        });

    const selected = [];

    // First fill the target with distinct countries.
    for (const group of rankedCountries) {
        if (selected.length >= maxServers) break;
        selected.push(group.primary);
    }

    // Do not pad the target with a second node from an already selected
    // country. If fewer distinct Tier-1 gaming countries exist, publish fewer
    // Gaming locations rather than weakening the quality or country invariant.
    return selected.slice(0, maxServers);
}

function applyFeaturedRegularBadges(
    indexEntries,
    healthResults,
    featuredTargets,
    selectedCountries = []
) {
    const targets = featuredTargets || calculateFeaturedTargetCounts(
        new Set(
            healthResults
                .filter(result => result.ok && !result.whiteList && result.country)
                .map(result => String(result.country).trim().toLowerCase())
        ).size
    );

    // Featured nodes must come from the same per-country top-3 pool that will
    // be published. Otherwise Fast/Gaming could promote a fourth server from a
    // country and silently violate the ordinary three-server country cap.
    const selectedFingerprints = new Set(
        (Array.isArray(selectedCountries) ? selectedCountries : [])
            .flatMap(country => country.members || [])
            .map(member => member?.linkFingerprint)
            .filter(Boolean)
    );
    const featuredCandidates = healthResults.filter(result =>
        !result.whiteList &&
        result.ok &&
        selectedFingerprints.has(result.linkFingerprint)
    );

    // Gaming gets first claim on the strongest low-latency countries. This
    // prevents Fast from consuming a country that is the only valid Gaming
    // candidate. Fast is then selected only from countries left over.
    const gaming = selectFeaturedGamingServers(
        featuredCandidates,
        new Set(),
        targets.gaming
    );
    if (gaming.some(item => String(item.country || "").trim().toLowerCase() === "russia")) {
        throw new Error("Russia must never be assigned to Gaming");
    }

    const gamingCountries = new Set(
        gaming
            .map(item => String(item.country || "").trim().toLowerCase())
            .filter(Boolean)
    );

    const fastAllowedCountries = new Set(
        [...FEATURED_COUNTRIES].filter(country => !gamingCountries.has(country))
    );

    const fast = selectFeaturedFastServers(
        featuredCandidates,
        targets.fast,
        fastAllowedCountries
    );
    if (fast.some(item => String(item.country || "").trim().toLowerCase() === "russia")) {
        throw new Error("Russia must never be assigned to Fast");
    }
    const fastFingerprints = new Set(fast.map(item => item.linkFingerprint));
    const gamingFingerprints = new Set(gaming.map(item => item.linkFingerprint));

    const featuredCountryOwners = new Map();
    for (const [category, items] of [["gaming", gaming], ["fast", fast]]) {
        for (const item of items) {
            const key = String(item.country || "").trim().toLowerCase();
            if (!key) continue;
            const owner = featuredCountryOwners.get(key);
            if (owner && owner !== category) {
                throw new Error(`Featured country conflict: ${item.country} is both ${owner} and ${category}`);
            }
            featuredCountryOwners.set(key, category);
        }
    }

    const byFingerprint = new Map(healthResults.map(result => [result.linkFingerprint, result]));
    const fastRankByFingerprint = new Map(
        fast.map((item, index) => [item.linkFingerprint, index + 1])
    );
    const gamingRankByFingerprint = new Map(
        gaming.map((item, index) => [item.linkFingerprint, index + 1])
    );

    const fastMeta = fast.map((item, index) => ({
        rank: index + 1,
        country: item.country,
        linkFingerprint: item.linkFingerprint,
        medianKbps: resultSpeed(item),
        connectionMedianMs: Number(item.connection?.medianMs) || 0,
    }));
    const gamingMeta = gaming.map((item, index) => ({
        rank: index + 1,
        country: item.country,
        linkFingerprint: item.linkFingerprint,
        score: Number(item.gaming?.score) || 0,
        medianKbps: resultSpeed(item),
        medianLatencyMs: Number(item.gaming?.medianLatencyMs) || 0,
        connectionMedianMs: Number(item.connection?.medianMs) || 0,
    }));

    for (const entry of indexEntries) {
        if (!entry || !entry.link) continue;
        const result = byFingerprint.get(fingerprintLink(entry.link));
        if (!result) continue;

        if (fastFingerprints.has(result.linkFingerprint)) {
            const rank = fastRankByFingerprint.get(result.linkFingerprint);
            const country = normalizeCountryName(result.country);
            const flag = flagForCountry(country) || '🌐';

            entry.featured = 'fast';
            if (Number.isInteger(rank) && rank > 0) {
                entry.featuredRank = rank;
            } else {
                delete entry.featuredRank;
            }
            entry.flag = flag;
            entry.country = country;
            entry.remarks = `${flag} 🔥 ${country}`.trim();
        } else if (gamingFingerprints.has(result.linkFingerprint)) {
            entry.featured = 'gaming';
            const rank = gamingRankByFingerprint.get(result.linkFingerprint);
            if (Number.isInteger(rank) && rank > 0) {
                entry.featuredRank = rank;
            } else {
                delete entry.featuredRank;
            }
        } else if (entry.featured === 'fast' || entry.featured === 'gaming') {
            delete entry.featured;
            delete entry.featuredRank;
        }
    }

    return { fast, gaming, fastMeta, gamingMeta };
}

async function buildGamingAssignments(
    selectedCountries,
    healthResults,
    candidateItems,
    featuredTargets = null,
    preselectedGaming = null
) {
    const candidateByFingerprint = new Map(
        (Array.isArray(candidateItems) ? candidateItems : [])
            .map(item => [fingerprintLink(item?.link || ''), item])
            .filter(([fingerprint, item]) => fingerprint && item)
    );

    const targets = featuredTargets || calculateFeaturedTargetCounts(
        Array.isArray(selectedCountries) ? selectedCountries.length : 0
    );
    const selected = Array.isArray(preselectedGaming)
        ? preselectedGaming
        : selectFeaturedGamingServers(
            healthResults,
            new Set(),
            targets.gaming
        );

    return selected.map((item, index) => {
        const selectedItem = candidateByFingerprint.get(item.linkFingerprint);
        const selectedLink = String(selectedItem?.link || '').trim();
        if (!selectedLink) return null;

        const country = normalizeCountryName(item.country) || "Europe";
        const flag = flagForCountry(country) || "🇪🇺";
        return {
            id: `gaming-${index + 1}`,
            country,
            flag,
            featured: "gaming",
            featuredRank: Math.floor(index / GAMING_SERVERS_PER_COUNTRY) + 1,
            gamingMemberRank: (index % GAMING_SERVERS_PER_COUNTRY) + 1,
            remarks: `${flag} 🎮 ${country}`.replace(/\s+/g, ' ').trim(),
            linkFingerprint: item.linkFingerprint,
            link: selectedLink,
            quality: item.quality,
            gaming: item.gaming,
            gamingTier: Number(item.gaming?.tier) || 0,
        };
    }).filter(Boolean);
}

async function main() {
    if (HEALTHCHECK_MODE !== "russia-gate") {
        await fs.access(
            XRAY_BIN
        );
    }

    let index = [];

    const candidateText =
        await fs.readFile(
            HEALTH_CANDIDATES_FILE,
            "utf8"
        );

    const candidates =
        JSON.parse(candidateText);

    if (!Array.isArray(candidates)) {
        throw new Error(
            `${path.basename(HEALTH_CANDIDATES_FILE)} must be an array`
        );
    }

    // The updater already enforces the regular-country allow-list. Repeat the
    // guard here as a fail-safe so a stale/hand-edited manifest cannot send an
    // excluded ordinary country (for example external Germany) through the
    // Russia Gate or the expensive health pipeline. LTE/whitelist candidates
    // intentionally remain independent of the ordinary country catalogue.
    index = candidates.filter(item => {
        const id = String(item?.id || "");
        const remarks = String(item?.remarks || "");
        const isWhiteList = Boolean(
            item?.whiteList === true ||
            MANAGED_WHITE_LIST_RE.test(id) ||
            /🏳️\s*LTE\b/i.test(remarks)
        );
        if (isWhiteList) return true;
        return isAllowedRegularCountry(String(item?.country || "").trim());
    });

    let updateStatus = null;
    try {
        updateStatus = JSON.parse(
            await fs.readFile(UPDATE_STATUS_FILE, "utf8")
        );
    } catch {
        throw new Error(
            "Source update status is missing; refusing to health-check a potentially stale candidate manifest."
        );
    }

    if (updateStatus?.refreshed !== true) {
        throw new Error(
            `Source refresh was not performed (${updateStatus?.reason || "unknown reason"}); refusing to reuse the previous candidate manifest.`
        );
    }

    const manifestText = await fs.readFile(HEALTH_CANDIDATES_FILE, "utf8");
    const manifestSha256 = crypto.createHash("sha256").update(manifestText).digest("hex");
    if (updateStatus.manifestSha256 !== manifestSha256) {
        throw new Error(
            `Source manifest generation mismatch: status=${updateStatus.manifestSha256 || "missing"}, manifest=${manifestSha256}`
        );
    }

    const missingManifestLinks = [];
    for (const candidate of candidates.filter(item => isManagedSourceId(item?.id))) {
        const linkFile = path.join(LINKS_DIR, `${candidate.id}.link`);
        try {
            await fs.access(linkFile);
        } catch {
            missingManifestLinks.push(candidate.id);
        }
    }
    if (missingManifestLinks.length) {
        throw new Error(
            `Fresh health manifest is out of sync with config/links: ${missingManifestLinks.length} managed .link files are missing. First ids: ${missingManifestLinks.slice(0, 10).join(", ")}`
        );
    }


    const committedIndexText = await fs.readFile(
        INDEX_FILE,
        "utf8"
    );

    const committedIndex = JSON.parse(committedIndexText);

    if (!Array.isArray(committedIndex)) {
        throw new Error("index.json must be an array");
    }

    const managedCandidateIds = new Set(
        index
            .filter(item => isManagedSourceId(item?.id))
            .map(item => item.id)
    );

    const nextIndexSeed = committedIndex.filter(
        item => !isManagedSourceId(item?.id)
    );

    let diagnosticReport = {};
    try {
        diagnosticReport = JSON.parse(
            await fs.readFile(path.join(ROOT, "source-report.json"), "utf8")
        );
    } catch {}

    const candidateMap = diagnosticReport.candidateMap || {};
    const candidateManifestByFingerprint = new Map(
        candidates
            .filter(item => item && item.link)
            .map(item => [
                fingerprintLink(item.link),
                item,
            ])
    );

    const getCandidateMeta = fingerprint => ({
        ...(candidateMap[fingerprint] || {}),
        ...(candidateManifestByFingerprint.get(fingerprint) || {}),
    });

    const expectedCandidateCount =
        Number(diagnosticReport.totalBeforeHealthCheck) || 0;

    if (
        expectedCandidateCount > 0 &&
        index.length !== expectedCandidateCount
    ) {
        throw new Error(
            `Health candidate manifest mismatch: ` +
            `manifest=${index.length}, expected=${expectedCandidateCount}. ` +
            `Refusing to fall back to index.json.`
        );
    }

    const nextIndex =
        [...nextIndexSeed];

    let passed =
        0;

    let failed =
        0;

    const managedItems =
        [];

    const healthResults = [];

    for (
        const item of index
    ) {
        if (
            isManagedSourceId(
                item?.id
            )
        ) {
            managedItems.push(
                item
            );
        } else {
            nextIndex.push(
                item
            );
        }
    }

    const checked =
        managedItems.length;
    const initialManagedCandidateCount = managedItems.length;

    let persistentState = {};
    try {
        persistentState = JSON.parse(await fs.readFile(HEALTH_STATE_FILE, "utf8"));
    } catch {}
    let cursor =
        0;

    const healthStartedAt = Date.now();
    const checkedLinkMeta = new Map();

    async function runLteXrayValidation(link) {
        const attempts = [];
        const targets = [...new Set(LTE_XRAY_TARGET_URLS)];

        for (let attempt = 1; attempt <= LTE_XRAY_ATTEMPTS; attempt += 1) {
            const startedAt = Date.now();
            let xray = null;

            try {
                xray = await startXray(link, {
                    udp: true,
                    startTimeoutMs: LTE_XRAY_START_TIMEOUT_MS,
                });

                if (!xray.ok) {
                    attempts.push({
                        attempt,
                        xrayStarted: false,
                        ok: false,
                        error: xray.error || "xray startup failed",
                        targetResults: [],
                        speedFallback: null,
                    });

                    if (attempt < LTE_XRAY_ATTEMPTS) {
                        await sleep(LTE_XRAY_RETRY_DELAY_MS);
                    }
                    continue;
                }

                const targetResults = [];
                for (const target of targets) {
                    const result = await probeTargetOnceWithRetries(
                        xray.socksPort,
                        target
                    );
                    targetResults.push(result);
                    if (result.ok) break;
                }

                const directPass = targetResults.find(result => result?.ok);
                let speedFallback = null;

                if (!directPass) {
                    speedFallback = await runLteXraySpeedFallback(xray.socksPort);
                }

                const passed = Boolean(directPass || speedFallback?.ok);
                attempts.push({
                    attempt,
                    xrayStarted: true,
                    ok: passed,
                    targetResults,
                    speedFallback,
                    durationMs: Math.max(Date.now() - startedAt, 0),
                });

                if (passed) {
                    return {
                        ok: true,
                        verdict: directPass ? "PASS-XRAY" : "PASS-XRAY-CLOUDFLARE",
                        attempts,
                        target: directPass?.targetUrl || LTE_XRAY_SPEED_FALLBACK_URL,
                        latencyMs: Number(directPass?.latencyMs || speedFallback?.elapsedMs) || 0,
                    };
                }
            } catch (error) {
                attempts.push({
                    attempt,
                    xrayStarted: Boolean(xray?.ok),
                    ok: false,
                    error: error?.message || String(error),
                    targetResults: [],
                    speedFallback: null,
                    durationMs: Math.max(Date.now() - startedAt, 0),
                });
            } finally {
                if (xray?.stop) await xray.stop();
            }

            if (attempt < LTE_XRAY_ATTEMPTS) {
                await sleep(LTE_XRAY_RETRY_DELAY_MS);
            }
        }

        return {
            ok: false,
            verdict: "FAIL-XRAY",
            attempts,
            target: "",
            latencyMs: 0,
        };
    }

    async function runLteXraySpeedFallback(socksPort) {
        return new Promise(resolve => {
            const startedAt = Date.now();
            const args = [
                "--silent",
                "--show-error",
                "--fail",
                "--connect-timeout",
                "4",
                "--max-time",
                String(Math.ceil(LTE_XRAY_SPEED_TIMEOUT_MS / 1000)),
                "--proxy",
                `socks5h://127.0.0.1:${socksPort}`,
                LTE_XRAY_SPEED_FALLBACK_URL,
                "--output",
                "/dev/null",
                "--write-out",
                "\n%{http_code}\n%{size_download}\n%{time_total}\n",
            ];

            const child = spawn("curl", args, {
                stdio: ["ignore", "pipe", "pipe"]
            });
            let stdout = "";
            let stderr = "";
            let settled = false;

            const finish = result => {
                if (settled) return;
                settled = true;
                resolve(result);
            };

            child.stdout.on("data", chunk => { stdout += String(chunk); });
            child.stderr.on("data", chunk => { stderr += String(chunk); });

            const timeout = setTimeout(() => {
                try { child.kill("SIGKILL"); } catch {}
            }, LTE_XRAY_SPEED_TIMEOUT_MS);

            child.once("error", error => {
                clearTimeout(timeout);
                finish({
                    ok: false,
                    url: LTE_XRAY_SPEED_FALLBACK_URL,
                    httpCode: 0,
                    bytes: 0,
                    elapsedMs: Math.max(Date.now() - startedAt, 0),
                    kbps: 0,
                    error: error?.message || "curl startup failed",
                });
            });

            child.once("exit", code => {
                clearTimeout(timeout);
                const lines = stdout.trim().split(/\r?\n/).map(value => value.trim()).filter(Boolean);
                const httpCode = Number(lines.at(-3)) || 0;
                const bytes = Number(lines.at(-2)) || 0;
                const totalSeconds = Number(lines.at(-1)) || 0;
                const elapsedMs = totalSeconds > 0
                    ? Math.round(totalSeconds * 1000)
                    : Math.max(Date.now() - startedAt, 0);
                const kbps = elapsedMs > 0
                    ? (bytes / 1024) / (elapsedMs / 1000)
                    : 0;
                const ok = code === 0 && httpCode >= 200 && httpCode < 400 &&
                    bytes >= LTE_XRAY_SPEED_MIN_BYTES && kbps >= LTE_XRAY_SPEED_MIN_KBPS;

                finish({
                    ok,
                    url: LTE_XRAY_SPEED_FALLBACK_URL,
                    httpCode,
                    bytes,
                    elapsedMs,
                    kbps: Math.round(kbps * 10) / 10,
                    error: ok
                        ? ""
                        : (stderr.trim() || `curl=${code}, HTTP=${httpCode || "?"}, ${bytes} bytes, ${Math.round(kbps * 10) / 10} KB/s`).slice(0, 700),
                });
            });
        });
    }

    async function checkItem(
        item,
        russiaProbe = null
    ) {
        const linkFile = path.join(LINKS_DIR, `${item.id}.link`);
        let link;

        try {
            link = (await fs.readFile(linkFile, "utf8")).trim();
        } catch {
            return { item, ok: false, reason: "missing link file" };
        }

        const linkFingerprint = fingerprintLink(link);
        checkedLinkMeta.set(item.id, {
            linkFingerprint,
            sourceMeta: getCandidateMeta(linkFingerprint) || null,
        });

        let url;
        try {
            url = new URL(link);
        } catch {
            return { item, ok: false, reason: "invalid URL" };
        }

        const protocol = getProtocol(link);
        const sourceMeta = getCandidateMeta(linkFingerprint) || null;
        const isWhiteListCandidate = Boolean(
            sourceMeta?.whiteList ||
            item?.whiteList === true ||
            MANAGED_WHITE_LIST_RE.test(String(item.id || ""))
        );

        // Russia Gate is shared. It is the only Russia-reachability gate for
        // LTE; regular servers continue to use their original local TCP probe
        // plus the full heavy health pipeline below.
        if (russiaProbe && !russiaProbe.gatePassed && !russiaProbe.gatePending) {
            return {
                item,
                ok: false,
                protocol,
                russiaProbe,
                reason: russiaProbe.reason || `Russia reachability failed: ${russiaProbe.globalping ? `Globalping ${russiaProbe.globalping.validReachedCities || 0}/3` : `Check-Host ${russiaProbe.checkHost?.nodesReachable || 0}/${russiaProbe.checkHost?.nodesTested || 0}`}`,
            };
        }

        // LTE/whitelist uses only the dedicated LTE pipeline:
        // Russia Gate -> exact-link Xray validation. Do not run a second
        // Globalping request or the ordinary HTTPS/Yandex/service/speed/gaming
        // checks after Xray.
        if (isWhiteListCandidate) {
            const lteXray = await runLteXrayValidation(link);

            if (!lteXray.ok) {
                return {
                    item,
                    ok: false,
                    protocol,
                    russiaProbe,
                    reason: `Russia Gate PASS + LTE Xray validation failed (${lteXray.attempts.length} attempt(s))`,
                    quality: null,
                    connection: null,
                    gaming: null,
                    remote: [],
                    updateConnectivity: null,
                    lteXray,
                };
            }

            return {
                item,
                ok: true,
                protocol,
                russiaProbe,
                stages: `Russia Gate PASS + exact-link Xray ${lteXray.verdict === "PASS-XRAY-CLOUDFLARE" ? "PASS (Cloudflare fallback)" : "PASS"}`,
                quality: null,
                connection: null,
                gaming: null,
                remote: [],
                updateConnectivity: null,
                lteXray,
            };
        }

        // REGULAR SERVERS: this block intentionally preserves the previous
        // production heavy-health behavior.
        const transport = getTransportType(protocol);
        const stage1 = transport === "tcp"
            ? await tcpProbe(url.hostname, url.port)
            : true;

        if (!stage1) {
            return {
                item,
                ok: false,
                protocol,
                russiaProbe,
                reason: "TCP unreachable"
            };
        }

        let xray = null;
        const updateConnectivity = {
            ok: false,
            url: SERVICE_BASE_URL,
            latencyMs: 0,
            error: "not tested",
        };

        try {
            xray = await startXray(link);

            if (!xray.ok) {
                return {
                    item,
                    ok: false,
                    protocol,
                    russiaProbe,
                    reason: `1/3 real stages passed; xray-startup: ${xray.error}`,
                };
            }

            const targetPool = HEALTH_TARGET_URLS;
            const targets = [...new Set(
                targetPool.map(value => String(value || "").trim()).filter(Boolean)
            )];

            if (targets.length < 1) {
                throw new Error("Need at least one distinct health-check target URL");
            }

            const remote = await Promise.all(
                targets.map(target => probeTargetOnceWithRetries(xray.socksPort, target))
            );
            const passedTargets = remote.filter(result => result?.ok);
            const failedTargets = remote.filter(result => !result?.ok);
            const connection = connectionMetrics(remote, { whiteList: false });

            // A successful proxy request is not enough for an ordinary server:
            // measured effective connection latency is itself a publication gate.
            // Keep this strict so slow/unsteady endpoints do not reach Happ just
            // because their bulk-speed provider happened to be fast.
            if (!connection.eligible) {
                return {
                    item,
                    ok: false,
                    protocol,
                    russiaProbe,
                    reason:
                        `${transport.toUpperCase()} + Xray + connection latency gate failed ` +
                        `(median ${connection.medianMs || "?"} ms, max ${Number.isFinite(connection.maxMs) ? connection.maxMs : "?"} ms; ` +
                        `required <= ${connection.limits?.medianMs} ms median / <= ${connection.limits?.singleMs} ms single)`,
                    quality: null,
                    connection,
                    remote,
                };
            }

            const quality = await runIndependentSpeedCheck(xray.socksPort);

            const details = failedTargets
                .map(result => `${result.targetUrl}: ${result.error || "proxy request failed"}`)
                .join(" | ");

            if (!quality.ok) {
                return {
                    item,
                    ok: false,
                    protocol,
                    russiaProbe,
                    reason:
                        `${transport.toUpperCase()} + Xray + real speed check failed ` +
                        `(${quality.passedCount}/${quality.providerCount} providers, ` +
                        `median ${quality.medianKbps} KB/s). ` +
                        `Synthetic HTTPS diagnostics: ${passedTargets.length}/${targets.length} passed` +
                        `${details ? `; ${details}` : ""}`,
                    quality,
                    connection,
                    remote,
                };
            }

            const gamingLatency = await measureGamingLatency(item.link, connection);
            const gaming = getGamingMetrics(remote, quality, gamingLatency);

            return {
                item,
                ok: true,
                protocol,
                russiaProbe,
                stages:
                    `${transport.toUpperCase()} + Xray + ${passedTargets.length}/${targets.length} HTTPS + ` +
                    `quality ${quality.passedCount}/${quality.providerCount} probes passed (avg passing ${quality.kbps} KB/s)`,
                quality,
                connection,
                gaming: { ...gaming, latencyProbeError: gamingLatency.error || "" },
                remote,
                updateConnectivity,
            };
        } catch (error) {
            return {
                item,
                ok: false,
                protocol,
                reason: error?.message || "xray health probe error",
            };
        } finally {
            if (xray?.stop) await xray.stop();
        }
    }

    async function worker() {
        while (true) {
            const item =
                managedItems[
                    cursor++
                ];

            if (!item) {
                return;
            }

            const result =
                await checkItem(
                    item,
                    russiaProbeByFingerprint.get(fingerprintLink(item.link || "")) || null
                );

            const meta = checkedLinkMeta.get(item.id) || {};
            const isWhiteList = Boolean(
                meta.sourceMeta?.whiteList ||
                MANAGED_WHITE_LIST_RE.test(String(item.id || ""))
            );

            const sourceCountry =
                isWhiteList
                    ? resolveKnownCountry(
                        meta.sourceMeta?.country || item?.country || ""
                    )
                    : "";
            const remarkCountry =
                isWhiteList
                    ? resolveKnownCountry(
                        extractWhiteListCountryFromRemarks(
                            String(item.remarks || "")
                        )
                    )
                    : "";

            let resolvedCountry =
                isWhiteList && result.ok
                    ? (
                        sourceCountry ||
                        remarkCountry ||
                        "Europe"
                    )
                    : (
                        meta.sourceMeta?.country ||
                        String(item.remarks || "")
                            .replace(/^\S+\s*/, "")
                            .replace(/\s+\d+$/, "")
                    );

            resolvedCountry = normalizeCountryName(resolvedCountry);

            if (isWhiteList && result.ok && !resolvedCountry) {
                resolvedCountry = "Europe";
            }

            healthResults.push({
                id: item.id,
                remarks: item.remarks || "",
                link: String(item.link || "").trim(),
                configFile: item.configFile || null,
                sourceKind: item.sourceKind || null,
                country: resolvedCountry,
                whiteList: isWhiteList,
                source: meta.sourceMeta?.source || item.source || "retained/manual",
                linkFingerprint: meta.linkFingerprint || "",
                ok: result.ok,
                protocol: result.protocol || "",
                stages: result.stages || "",
                reason: result.reason || "",
                quality: result.quality || null,
                connection: result.connection || null,
                gaming: result.gaming || null,
                remote: result.remote || [],
                updateConnectivity: result.updateConnectivity || null,
                russiaProbe: result.russiaProbe || null,
                telegram: result.telegram || null,
                lteXray: result.lteXray || null,
            });

            const completed = passed + failed;
            if (completed % 50 === 0 || completed === checked) {
                const elapsed = Math.round((Date.now() - healthStartedAt) / 1000);
                console.log(`HEALTH PROGRESS ${completed}/${heavyChecked}: ${passed} passed, ${failed} failed, ${elapsed}s elapsed`);
            }

            if (result.ok) {
                console.log(
                    `HEALTH PASS ${item.id}: ${result.protocol}`
                );

                passed +=
                    1;

                continue;
            }

            console.log(
                `HEALTH FAIL ${item.id}: ${result.reason}`
            );

            failed +=
                1;

            // Keep the live links directory untouched while checks run.
            // Failed entries are removed only from the atomic staged pool below.
        }
    }

    // Russia reachability is a dedicated pipeline stage. In `russia-gate` mode
    // every managed candidate is checked (or reused from a recent cached result),
    // then the full gate is persisted for the next job. The normal health mode
    // only consumes that immutable gate output and never calls Check-Host again.
    const russiaProbeByFingerprint = new Map();
    // These counters are also consumed by the normal heavy-health mode below.
    // Keep them in the main function scope so an russia-gate run can populate
    // them and a subsequent health run can report/consume the persisted gate.
    let russiaGateChecked = 0;
    let russiaGatePassed = 0;
    let russiaGateFailures = 0;
    let russiaGatePending = 0;
    let russiaGateBudgetSkipped = 0;
    let russiaGatePolicySkipped = 0;

    const cachedRussiaGate =
        persistentState?.russiaGate && typeof persistentState.russiaGate === "object"
            ? persistentState.russiaGate
            : {};

    if (HEALTHCHECK_MODE === "russia-gate") {
        ACTIVE_CHECK_HOST_RUSSIA_NODES = await resolveRussianCheckHostNodes();
        const requiredRussiaItems = [...managedItems];

        // Discover the published subset first. For four/five published nodes,
        // require three operational canaries, then keep every published node
        // in each endpoint request and require 3 positive votes. Three-node
        // inventories keep their legacy 2/3 policy; one node is combined with
        // two Globalping votes, and zero nodes use Globalping alone.
        const russiaPreflight = await checkHostProviderPreflight(requiredRussiaItems);
        const selectedLiveNodes = Array.isArray(russiaPreflight?.selectedLiveNodes)
            ? russiaPreflight.selectedLiveNodes
            : [];
        const useGlobalpingFallback = selectedLiveNodes.length === 0;
        const useHybridChecker = selectedLiveNodes.length === 1;
        ACTIVE_CHECK_HOST_RUSSIA_NODES = [...selectedLiveNodes];
        ACTIVE_CHECK_HOST_GATE_QUORUM = Number(russiaPreflight.quorumRequired) || 0;
        const russiaCheckerMode = useGlobalpingFallback
            ? "globalping-fallback"
            : useHybridChecker
                ? "checkhost-1-plus-globalping-2"
                : `checkhost-${ACTIVE_CHECK_HOST_GATE_QUORUM}-of-${ACTIVE_CHECK_HOST_RUSSIA_NODES.length}`;

        console.log(
            `RUSSIA CHECKER PREFLIGHT: ${russiaPreflight.nodesUsable ?? russiaPreflight.nodesReachable ?? 0}/${russiaPreflight.nodesTested} ` +
            `checker node(s) returned enough definitive canary responses; mode=${russiaCheckerMode}; selected=${ACTIVE_CHECK_HOST_RUSSIA_NODES.join(",") || "none"}`
        );

        console.log(
            `RUSSIA GATE START: primary=${useGlobalpingFallback ? "unavailable" : `Check-Host ${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length}`}; ` +
            `fallback=${useGlobalpingFallback
                ? "Globalping 2/3 quorum across 3 dynamic Russian locations"
                : useHybridChecker
                    ? "combined 2/3 quorum: one Check-Host node + two Globalping Russian locations"
                    : "Globalping 2/3 only on per-endpoint Check-Host uncertainty"}; ` +
            `cache=${RUSSIA_GATE_USE_CACHE ? "enabled" : "disabled"}; ` +
            `adaptive-pacing=check-host>=${CHECK_HOST_TOTAL_MIN_INTERVAL_MS}ms, globalping-create>=${GLOBALPING_MIN_CREATE_INTERVAL_MS}ms; ` +
            `nodes=${ACTIVE_CHECK_HOST_RUSSIA_NODES.join(",") || "none"}`
        );

        const endpointGroups = new Map();
        for (const item of requiredRussiaItems) {
            const fp = fingerprintLink(item.link || "");
            const key = russiaGateEndpointKey(item);
            const group = endpointGroups.get(key) || { key, representative: item, members: [] };
            group.members.push({ item, fp });
            endpointGroups.set(key, group);
        }
        const russiaEndpointGroups = [...endpointGroups.values()];
        const russiaGateStartedAt = Date.now();
        let russiaFreshEndpointChecks = 0;
        let russiaCacheHits = 0;
        let russiaCheckHostUnavailable = 0;
        let russiaCheckHostRateLimited = 0;

        console.log(
            `RUSSIA GATE WORKSET: candidates=${requiredRussiaItems.length}; ` +
            `uniqueEndpointChecks=${russiaEndpointGroups.length}; ` +
            `dedupeSaved=${Math.max(0, requiredRussiaItems.length - russiaEndpointGroups.length)}; ` +
            `positiveReachability=${useGlobalpingFallback
                ? "Globalping 2/3"
                : useHybridChecker
                    ? "Check-Host + Globalping 2/3 combined"
                    : `Check-Host ${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length}`}`
        );

        const freshEndpointGroups = [];
        const checkerCacheSignature = `${russiaCheckerMode}|${ACTIVE_CHECK_HOST_RUSSIA_NODES.join(",")}`;
        for (const group of russiaEndpointGroups) {
            const now = Date.now();
            const cacheCandidates = group.members.map(member => {
                const cached = cachedRussiaGate[member.fp];
                const cachedAt = Number(cached?.checkedAt) || 0;
                // Cache only deterministic Check-Host-only verdicts. Hybrid
                // and Globalping modes depend on live probe inventory/quota.
                return RUSSIA_GATE_USE_CACHE && !useGlobalpingFallback && !useHybridChecker && cached &&
                    Number(cached.gateAlgorithmVersion) === RUSSIA_GATE_ALGORITHM_VERSION &&
                    cached.gateCheckerSignature === checkerCacheSignature &&
                    cachedAt > 0 && cachedAt <= now && now - cachedAt < RUSSIA_GATE_STATE_MAX_AGE_MS
                    ? cached
                    : null;
            });

            if (cacheCandidates.length && cacheCandidates.every(Boolean)) {
                const first = cacheCandidates[0];
                const allSameVerdict = cacheCandidates.every(c =>
                    Boolean(c.gatePassed) === Boolean(first.gatePassed) &&
                    Boolean(c.gatePending) === Boolean(first.gatePending)
                );
                if (allSameVerdict) {
                    for (const member of group.members) {
                        russiaProbeByFingerprint.set(member.fp, {
                            ...first,
                            deduplicatedEndpointKey: group.key,
                            fromCache: true
                        });
                        russiaGateChecked += 1;
                        russiaCacheHits += 1;
                        if (first.gatePassed) russiaGatePassed += 1;
                        else if (first.gatePending) russiaGatePending += 1;
                        else russiaGateFailures += 1;
                    }
                    continue;
                }
            }
            freshEndpointGroups.push(group);
        }

        const fallbackStartedAt = Date.now();
        const makeGlobalpingProbe = (group, fallbackResult, checkHost = null, hybrid = false) => {
            const result = fallbackResult || {
                verdict: "UNKNOWN-GLOBALPING",
                globalpingVerdict: "UNKNOWN-GLOBALPING",
                serviceFailure: true,
                error: "Globalping did not return a result for this endpoint",
                validReachedCities: 0,
                cities: [],
            };
            const transport = getTransportType(getProtocol(group.representative.link || ""));
            const budgetSkipped = result.verdict === "SKIPPED-BUDGET" || result.budgetSkipped === true;
            const policySkipped = result.verdict === "SKIPPED-POLICY" || result.policySkipped === true;
            const exclusionSkipped = budgetSkipped || policySkipped;
            const passed = hybrid
                ? result.verdict === "PASS-HYBRID"
                : result.verdict === "PASS-GLOBALPING" && Number(result.validReachedCities) >= 2;
            const unavailable = !exclusionSkipped && (
                result.verdict === "UNKNOWN-GLOBALPING" || result.verdict === "UNKNOWN-HYBRID"
            );
            const checkHostResult = checkHost || {
                provider: "check-host",
                ok: false,
                unavailable: true,
                skipped: true,
                nodesTested: 0,
                nodesReachable: 0,
                nodesInconclusive: 0,
                quorumRequired: ACTIVE_CHECK_HOST_GATE_QUORUM,
                quorumMet: false,
                error: russiaPreflight.selectionReason,
                results: [],
            };
            const reason = budgetSkipped
                ? `Endpoint excluded from this generation because Globalping quota did not cover all candidates: ${result.error || "quota exhausted"}`
                : policySkipped
                    ? `Endpoint excluded from this generation because Globalping does not permit this target: ${result.error || "target policy rejection"}`
                    : passed && hybrid
                        ? `Hybrid Russia Gate passed: ${Number(result.hybridVote?.positiveVotes) || 0}/3 positive votes (one Check-Host + two Globalping locations; 2/3 required)`
                        : passed
                            ? "Check-Host unavailable; Globalping fallback passed with at least 2/3 dynamic Russian locations"
                            : unavailable
                                ? `${hybrid ? "Hybrid Russia Gate" : "Globalping fallback"} is inconclusive: ${result.error || "not enough definitive provider results"}`
                                : hybrid
                                    ? `Hybrid Russia Gate failed: ${Number(result.hybridVote?.positiveVotes) || 0}/3 positive votes (2/3 required)`
                                    : `Globalping fallback failed: ${Number(result.validReachedCities) || 0}/${Number(result.selectedLocationCount) || 3} Russian locations reached the endpoint (2/3 required)`;
            return {
                required: true,
                skipped: exclusionSkipped,
                gatePassed: passed,
                gateSkipped: exclusionSkipped,
                budgetSkipped,
                policySkipped,
                // A provider-side UNKNOWN is not a negative reachability result.
                // Keep it pending so the coordinator can protect the active
                // publication instead of quarantining a server on missing evidence.
                gatePending: unavailable,
                anyReachable: passed,
                providersUnavailable: unavailable,
                transport,
                primaryChecker: getPrimaryCheckerEvidence(checkHostResult.results, transport),
                checkHost: checkHostResult,
                globalping: result,
                reason,
                checkedAt: Date.now(),
            };
        };
        const toGlobalpingEndpoints = (groups, checkHostOutcomes = null) => groups.map(group => ({
            key: group.key,
            link: String(group.representative.link || "").trim(),
            transport: getTransportType(getProtocol(group.representative.link || "")),
            checkHost: checkHostOutcomes?.get(group.key)?.checkHost || null,
        }));
        const runStrictGlobalpingFallback = async (groups, { hybrid = false, checkHostOutcomes = null } = {}) => runGlobalpingStrictFallback({
            endpoints: toGlobalpingEndpoints(groups, checkHostOutcomes),
            enabled: true,
            apiBase: GLOBALPING_API_BASE,
            token: GLOBALPING_TOKEN,
            reserveTests: GLOBALPING_RUSSIA_RESERVE_TESTS,
            cityLimit: hybrid ? 2 : 3,
            hybridCheckHostVotes: hybrid,
            minCreateIntervalMs: GLOBALPING_MIN_CREATE_INTERVAL_MS,
            timeoutMs: GLOBALPING_TIMEOUT_MS,
            pollMs: GLOBALPING_POLL_MS,
            mtrTimeoutSeconds: GLOBALPING_MTR_TIMEOUT_SECONDS,
        });

        let coordinator;
        let globalpingFallback = null;
        let russiaBudgetSkippedEndpointGroups = 0;
        let russiaPolicySkippedEndpointGroups = 0;
        if (useGlobalpingFallback) {
            globalpingFallback = await runStrictGlobalpingFallback(freshEndpointGroups);
            const outcomes = new Map();
            for (const group of freshEndpointGroups) {
                outcomes.set(group.key, makeGlobalpingProbe(group, globalpingFallback.endpointResults[group.key]));
            }
            coordinator = {
                outcomes,
                elapsedMs: Date.now() - fallbackStartedAt,
                createdRequests: 0,
                createFailures: 0,
                unresolved: 0,
                pendingRequests: [],
                finalDrain: { timeoutMs: 0, pollMs: 0, rounds: 0, resolved: 0, unresolved: 0 },
                rateTelemetry: null,
            };
        } else {
            coordinator = await runRussiaGateEndpointCoordinator(
                freshEndpointGroups,
                { maxInFlight: CHECK_HOST_MAX_IN_FLIGHT }
            );

            if (useHybridChecker) {
                // One operational Check-Host node contributes one vote. Two
                // independent Russian Globalping locations provide the other
                // votes; the combined result still requires 2 positive votes.
                const hybridFallbackStartedAt = Date.now();
                globalpingFallback = await runStrictGlobalpingFallback(freshEndpointGroups, {
                    hybrid: true,
                    checkHostOutcomes: coordinator.outcomes,
                });
                for (const group of freshEndpointGroups) {
                    const checkHostProbe = coordinator.outcomes.get(group.key);
                    coordinator.outcomes.set(
                        group.key,
                        makeGlobalpingProbe(
                            group,
                            globalpingFallback.endpointResults[group.key],
                            checkHostProbe?.checkHost || null,
                            true,
                        )
                    );
                }
                coordinator.elapsedMs += Date.now() - hybridFallbackStartedAt;
            } else {

                const unavailableGroups = freshEndpointGroups.filter(group => {
                    const probe = coordinator.outcomes.get(group.key);
                    return probe?.checkHost?.unavailable === true ||
                        (probe?.gatePending === true && probe?.providersUnavailable === true);
                });
                if (unavailableGroups.length) {
                    const endpointFallbackStartedAt = Date.now();
                    globalpingFallback = await runStrictGlobalpingFallback(unavailableGroups);
                    for (const group of unavailableGroups) {
                        const checkHostProbe = coordinator.outcomes.get(group.key);
                        coordinator.outcomes.set(
                            group.key,
                            makeGlobalpingProbe(group, globalpingFallback.endpointResults[group.key], checkHostProbe?.checkHost || null)
                        );
                    }
                    coordinator.elapsedMs += Date.now() - endpointFallbackStartedAt;
                }
            }
        }

        const nodeEvidenceRows = [
            ...russiaProbeByFingerprint.values(),
            ...coordinator.outcomes.values(),
        ];
        const nodeStats = ACTIVE_CHECK_HOST_RUSSIA_NODES.map(node => {
            const stats = { node, candidateChecks: 0, reachable: 0, inconclusive: 0, timeouts: 0, rateLimited: 0, otherErrors: 0 };
            for (const row of nodeEvidenceRows) {
                if (!row?.required || !row?.checkHost) continue;
                const nodeResult = Array.isArray(row.checkHost.results)
                    ? row.checkHost.results.find(result => result?.node === node)
                    : null;
                if (!nodeResult) continue;
                stats.candidateChecks += 1;
                if (nodeResult.reachable) stats.reachable += 1;
                if (nodeResult.inconclusive) stats.inconclusive += 1;
                const errorText = String(nodeResult.error || "");
                if (/timeout|timed out|aborted/i.test(errorText)) stats.timeouts += 1;
                if (row.checkHost.rateLimited) stats.rateLimited += 1;
                if (!nodeResult.reachable && !nodeResult.inconclusive && errorText && !/timeout|timed out|aborted/i.test(errorText)) stats.otherErrors += 1;
            }
            return stats;
        });

        const russiaGateDiagnostics = {
            generatedAt: new Date().toISOString(),
            algorithmVersion: RUSSIA_GATE_ALGORITHM_VERSION,
            checkerMode: russiaCheckerMode,
            warning: useGlobalpingFallback
                ? "No Check-Host node passed preflight; Globalping 2/3 across three dynamically selected Russian locations was used."
                : useHybridChecker
                    ? "One Check-Host node passed preflight; each endpoint uses a combined 2/3 vote from one Check-Host node and two Globalping Russian locations."
                    : globalpingFallback
                        ? `Check-Host quorum ${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length} passed preflight; Globalping 2/3 was used only for endpoint-level Check-Host uncertainty.`
                        : `Check-Host quorum ${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length} is required for each endpoint.`,
            globalpingFallback: globalpingFallback?.diagnostic || null,
            configuredNodes: CHECK_HOST_RUSSIA_NODES,
            candidateCount: requiredRussiaItems.length,
            uniqueEndpointChecks: russiaEndpointGroups.length,
            dedupeSaved: Math.max(0, requiredRussiaItems.length - russiaEndpointGroups.length),
            positiveReachabilityRequired: useHybridChecker || useGlobalpingFallback ? 2 : ACTIVE_CHECK_HOST_GATE_QUORUM,
            votePolicy: useHybridChecker
                ? { requiredPositiveVotes: 2, totalVotes: 3, votes: ["check-host:1", "globalping:2"] }
                : useGlobalpingFallback
                    ? { requiredPositiveVotes: 2, totalVotes: 3, votes: ["globalping:3"] }
                    : { requiredPositiveVotes: ACTIVE_CHECK_HOST_GATE_QUORUM, totalVotes: ACTIVE_CHECK_HOST_RUSSIA_NODES.length, votes: ["check-host"] },
            selectedNodes: ACTIVE_CHECK_HOST_RUSSIA_NODES,
            nodeStats,
            checkerPreflight: russiaPreflight,
            activeWindow: Number(process.env.HEALTHCHECK_RUSSIA_ACTIVE_WINDOW) || 24,
            maxInFlight: CHECK_HOST_MAX_IN_FLIGHT,
            coordinator: {
                elapsedMs: coordinator.elapsedMs,
                createdRequests: coordinator.createdRequests,
                createFailures: coordinator.createFailures,
                unresolved: coordinator.unresolved,
                pendingRequests: coordinator.pendingRequests,
                finalDrain: coordinator.finalDrain,
            },
            rateTelemetry: coordinator.rateTelemetry,
        };
        for (const group of freshEndpointGroups) {
            let probe = coordinator.outcomes.get(group.key);
            if (!probe) {
                probe = {
                    required: true,
                    skipped: false,
                    gatePassed: false,
                    gatePending: true,
                    reason: "Russia gate coordinator produced no result",
                    providersUnavailable: true,
                    transport: getTransportType(getProtocol(group.representative.link || "")),
                    checkedAt: Date.now()
                };
            }

            if (probe?.budgetSkipped) russiaBudgetSkippedEndpointGroups += 1;
            else if (probe?.policySkipped) russiaPolicySkippedEndpointGroups += 1;
            else russiaFreshEndpointChecks += 1;
            if (probe?.checkHost?.unavailable) russiaCheckHostUnavailable += 1;
            if (probe?.checkHost?.rateLimited) russiaCheckHostRateLimited += 1;

            for (const member of group.members) {
                const memberProbe = { ...probe, deduplicatedEndpointKey: group.key };
                russiaProbeByFingerprint.set(member.fp, memberProbe);
                russiaGateChecked += 1;
                if (memberProbe.gatePassed) russiaGatePassed += 1;
                else if (memberProbe.gatePending) russiaGatePending += 1;
                else if (memberProbe.budgetSkipped) {
                    russiaGateBudgetSkipped += 1;
                } else if (memberProbe.policySkipped) {
                    russiaGatePolicySkipped += 1;
                } else {
                    russiaGateFailures += 1;
                }
            }
        }

        const unrepresentedCandidates = Math.max(0, requiredRussiaItems.length - russiaGateChecked);
        if (unrepresentedCandidates > 0) {
            // Candidates without a normalized endpoint key never entered a
            // checker request. They are incomplete evidence, not negatives.
            russiaGatePending += unrepresentedCandidates;
        }

        const elapsedMs = Math.max(1, Date.now() - russiaGateStartedAt);
        const endpointRate = russiaFreshEndpointChecks / (elapsedMs / 1000);
        console.log(
            `RUSSIA GATE COORDINATOR COMPLETE: checkedEndpoints=${russiaFreshEndpointChecks}/${russiaEndpointGroups.length}; ` +
            `excludedByQuota=${russiaBudgetSkippedEndpointGroups}; ` +
            `excludedByTargetPolicy=${russiaPolicySkippedEndpointGroups}; ` +
            `inFlightMax=${CHECK_HOST_MAX_IN_FLIGHT}; elapsed=${Math.round(elapsedMs / 1000)}s; ` +
            `rate=${endpointRate.toFixed(2)}/s`
        );

        russiaGateDiagnostics.coverage = {
            candidates: requiredRussiaItems.length,
            checked: Math.max(0, russiaGateChecked - russiaGateBudgetSkipped - russiaGatePolicySkipped),
            processed: russiaGateChecked,
            passed: russiaGatePassed,
            failed: russiaGateFailures,
            pending: russiaGatePending,
            excludedForBudget: russiaGateBudgetSkipped,
            excludedForPolicy: russiaGatePolicySkipped,
            uniqueEndpoints: russiaEndpointGroups.length,
            freshEndpoints: russiaFreshEndpointChecks,
            excludedEndpointGroupsForBudget: russiaBudgetSkippedEndpointGroups,
            excludedEndpointGroupsForPolicy: russiaPolicySkippedEndpointGroups,
            unrepresentedCandidates,
        };
        russiaGateDiagnostics.publicationAllowed = russiaGatePending === 0;
        russiaGateDiagnostics.publicationBlockReason = russiaGatePending > 0
            ? "Russia reachability could not be established for every candidate because one or more checker results are pending/unknown. The last committed config must remain active."
            : russiaGateBudgetSkipped + russiaGatePolicySkipped > 0
                ? `${russiaGateBudgetSkipped + russiaGatePolicySkipped} candidates were deliberately excluded (quota=${russiaGateBudgetSkipped}, target-policy=${russiaGatePolicySkipped}); only positively verified candidates may be published.`
                : "All required candidates received a definitive Russia reachability verdict.";
        await fs.writeFile(
            RUSSIA_GATE_DIAGNOSTICS_FILE,
            `${JSON.stringify(russiaGateDiagnostics, null, 2)}\n`,
            "utf8"
        );

        // Unknown is not equivalent to unreachable. Provider/service failures
        // still stop publication and preserve the last committed pool. Known
        // quota shortages and explicit Globalping target-policy rejections are
        // handled as deliberate exclusions: they are not cached or labelled
        // unreachable, and only positively verified candidates enter the pool.
        if (russiaGatePending > 0) {
            const fallbackReason = String(globalpingFallback?.diagnostic?.skippedReason || "").trim();
            const details = fallbackReason ? ` Details: ${fallbackReason}.` : "";
            throw new Error(
                `Russia Gate coverage incomplete: ${russiaGatePending}/${requiredRussiaItems.length} candidate(s) are pending/unknown.` +
                `${details} No partial config will be published; the last committed VPN pool remains active.`
            );
        }

        if (!RUSSIA_GATE_USE_CACHE &&
            russiaFreshEndpointChecks + russiaBudgetSkippedEndpointGroups + russiaPolicySkippedEndpointGroups !== russiaEndpointGroups.length) {
            throw new Error(
                `Russia gate did not produce an explicit result for every unique endpoint: ` +
                `${russiaFreshEndpointChecks} checked + ${russiaBudgetSkippedEndpointGroups} quota-skipped + ` +
                `${russiaPolicySkippedEndpointGroups} target-policy-skipped / ${russiaEndpointGroups.length}`
            );
        }

        for (const [fp, probe] of russiaProbeByFingerprint) {
            if (probe?.checkedAt && !probe.fromCache && !probe.budgetSkipped && !probe.policySkipped) {
                cachedRussiaGate[fp] = {
                    ...probe,
                    gateAlgorithmVersion: RUSSIA_GATE_ALGORITHM_VERSION,
                    gateCheckerSignature: checkerCacheSignature,
                    checkHost: probe.checkHost
                        ? {
                            provider: probe.checkHost.provider,
                            ok: Boolean(probe.checkHost.ok),
                            unavailable: Boolean(probe.checkHost.unavailable),
                            inconclusive: Boolean(probe.checkHost.inconclusive),
                            nodesTested: Number(probe.checkHost.nodesTested) || 0,
                            nodesReachable: Number(probe.checkHost.nodesReachable) || 0,
                            minLatencyMs: Number(probe.checkHost.minLatencyMs) || 0,
                            rateLimited: Boolean(probe.checkHost.rateLimited),
                            error: probe.checkHost.error || "",
                        }
                        : probe.checkHost,
                };
            }
        }

        const { state: nextState, beforeCount, retainedCount, removedExpired, removedInvalid, removedOverflow } =
            pruneRussiaGateState(
                {
                    ...persistentState,
                    russiaGate: cachedRussiaGate,
                },
                {
                    now: Date.now(),
                    maxAgeMs: RUSSIA_GATE_STATE_MAX_AGE_MS,
                },
            );
        await fs.writeFile(HEALTH_STATE_FILE, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
        console.log(
            `RUSSIA GATE STATE RETENTION: ${beforeCount} -> ${retainedCount} entries; ` +
            `${removedExpired} expired, ${removedInvalid} invalid, ${removedOverflow} over limit.`,
        );

        const gateResults = managedItems.map(item => {
            const fp = fingerprintLink(item.link || "");
            const probe = russiaProbeByFingerprint.get(fp) || {
                required: true,
                gatePassed: false,
                gatePending: true,
                checkedAt: Date.now(),
                reason: "Russia gate result missing"
            };
            const sourceMeta = getCandidateMeta(fp) || null;
            return {
                id: item.id,
                link: String(item.link || "").trim(),
                source: sourceMeta?.source || item.source || "retained/manual",
                country: sourceMeta?.country || "",
                required: Boolean(probe.required),
                gatePassed: Boolean(probe.gatePassed),
                gatePending: Boolean(probe.gatePending),
                checkedAt: Number(probe.checkedAt) || Date.now(),
                probe,
            };
        });

        await fs.writeFile(
            RUSSIA_GATE_FILE,
            `${JSON.stringify({
                generatedAt: new Date().toISOString(),
                generationId: updateStatus.generationId || null,
                manifestSha256,
                candidates: checked,
                requiredCandidates: gateResults.filter(item => item.required).length,
                allowedCandidates: gateResults.filter(item => item.required && item.gatePassed).length,
                failedCandidates: gateResults.filter(item => item.required && !item.gatePassed && !item.gatePending && !item.probe?.budgetSkipped && !item.probe?.policySkipped).length,
                skippedCandidates: gateResults.filter(item => item.required && (item.probe?.budgetSkipped || item.probe?.policySkipped)).length,
                budgetSkippedCandidates: gateResults.filter(item => item.required && item.probe?.budgetSkipped).length,
                policySkippedCandidates: gateResults.filter(item => item.required && item.probe?.policySkipped).length,
                pendingCandidates: gateResults.filter(item => item.required && item.gatePending).length,
                coverageComplete: russiaGatePending === 0,
                fullCandidateCoverage: russiaGatePending === 0 && russiaGateBudgetSkipped === 0 && russiaGatePolicySkipped === 0,
                checkerMode: russiaCheckerMode,
                warning: russiaGateBudgetSkipped + russiaGatePolicySkipped > 0
                    ? `⚠️ ${russiaGateBudgetSkipped + russiaGatePolicySkipped} candidates were deliberately excluded (quota=${russiaGateBudgetSkipped}, Globalping target policy=${russiaGatePolicySkipped}); only positively verified endpoints were retained.`
                    : useGlobalpingFallback
                        ? "⚠️ No Check-Host node passed preflight; Globalping 2/3 across three dynamic Russian locations was applied."
                        : useHybridChecker
                            ? "⚠️ One Check-Host node was combined with two Globalping Russian locations; the shared positive quorum is 2/3."
                            : globalpingFallback
                                ? `Check-Host quorum ${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length} passed preflight; Globalping 2/3 was used for endpoint-level uncertainty.`
                                : `Accepted candidates passed Check-Host quorum ${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length}.`,
                globalpingFallback: globalpingFallback?.diagnostic || null,
                nodeStats,
                checkerPreflight: russiaPreflight,
                cachedResults: gateResults.filter(item => {
                    if (item.probe?.budgetSkipped || item.probe?.policySkipped) return false;
                    const age = Date.now() - (Number(item.checkedAt) || 0);
                    return age >= 0 && age < RUSSIA_GATE_STATE_MAX_AGE_MS;
                }).length,
                checkHostNodes: ACTIVE_CHECK_HOST_RUSSIA_NODES,
                configuredCheckHostNodes: CHECK_HOST_RUSSIA_NODES,
                stateMaxAgeMs: RUSSIA_GATE_STATE_MAX_AGE_MS,
                gateAlgorithmVersion: RUSSIA_GATE_ALGORITHM_VERSION,
                results: gateResults,
            }, null, 2)}\n`, "utf8"
        );

        console.log(
            `RUSSIA GATE COMPLETE: ${russiaGatePassed} pass, ${russiaGateFailures} fail, ` +
            `${russiaGateBudgetSkipped} excluded by quota, ` +
            `${russiaGatePolicySkipped} excluded by target policy, ${russiaGatePending} pending; ` +
            `results written to ${path.relative(ROOT, RUSSIA_GATE_FILE)}`
        );
        return;
    }

    let gateReport;
    try {
        gateReport = JSON.parse(await fs.readFile(RUSSIA_GATE_FILE, "utf8"));
    } catch (error) {
        throw new Error(`Russia gate report is missing or unreadable: ${error?.message || error}`);
    }

    if (gateReport?.manifestSha256 !== manifestSha256) {
        throw new Error(
            `Russia gate manifest mismatch: gate=${gateReport?.manifestSha256 || "missing"}, manifest=${manifestSha256}`
        );
    }

    if (Number(gateReport?.candidates) !== checked) {
        throw new Error(
            `Russia gate candidate mismatch: gate=${gateReport?.candidates || 0}, candidates=${checked}`
        );
    }

    if (gateReport?.coverageComplete !== true || Number(gateReport?.pendingCandidates || 0) > 0) {
        throw new Error(
            `Russia Gate coverage is incomplete (${Number(gateReport?.pendingCandidates) || 0} pending/unknown). ` +
            `Refusing to replace the last committed VPN pool with a partial candidate set.`
        );
    }

    for (const row of Array.isArray(gateReport.results) ? gateReport.results : []) {
        russiaProbeByFingerprint.set(String(row?.link || "") ? fingerprintLink(row.link) : String(row.id || ""), row.probe || row);
    }

    russiaGateChecked = checked;
    russiaGatePassed = Number(gateReport?.allowedCandidates) || 0;
    russiaGateFailures = Number(gateReport?.failedCandidates) || 0;
    russiaGateBudgetSkipped = Number(gateReport?.budgetSkippedCandidates ?? gateReport?.skippedCandidates) || 0;
    russiaGatePolicySkipped = Number(gateReport?.policySkippedCandidates) || 0;
    russiaGatePending = Math.max(
        0,
        Number(gateReport?.requiredCandidates) - russiaGatePassed - russiaGateFailures - russiaGateBudgetSkipped - russiaGatePolicySkipped
    );

    // Only candidates positively verified by the Russia gate proceed to their
    // protocol-specific health branch. Pending/unknown reachability is
    // deliberately excluded from publication.
    const healthEligibleItems = [];
    for (const item of managedItems) {
        const fp = fingerprintLink(item.link || "");
        const probe = russiaProbeByFingerprint.get(fp);
        if (probe?.gatePassed) {
            healthEligibleItems.push(item);
            continue;
        }

        // Quota-skipped and Globalping-policy-rejected endpoints are deliberately
        // absent from this update; neither state is a reachability failure and
        // neither belongs in failure history/quarantine.
        if (probe?.budgetSkipped === true || probe?.policySkipped === true) continue;

        const sourceMeta = getCandidateMeta(fp) || null;
        const resolvedCountry =
            resolveKnownCountry(sourceMeta?.country || item?.country || "") ||
            resolveKnownCountry(
                extractWhiteListCountryFromRemarks(String(item.remarks || ""))
            ) ||
            String(item.remarks || "").replace(/^\S+\s*/, "").replace(/\s+\d+$/, "");
        const isWhiteList = Boolean(
            sourceMeta?.whiteList ||
            item?.whiteList === true ||
            MANAGED_WHITE_LIST_RE.test(String(item.id || ""))
        );
        healthResults.push({
            id: item.id, remarks: item.remarks || "", link: String(item.link || "").trim(),
            configFile: item.configFile || null, sourceKind: item.sourceKind || null, country: resolvedCountry,
            whiteList: isWhiteList, source: sourceMeta?.source || item.source || "retained/manual", linkFingerprint: fp,
            ok: false, protocol: getProtocol(item.link || ""), stages: "",
            reason: probe?.reason || `Russia reachability failed: Check-Host ${probe.checkHost?.nodesReachable || 0}/${probe.checkHost?.nodesTested || 0}`,
            quality: null, connection: null, gaming: null, remote: [], updateConnectivity: null,
            russiaProbe: probe, telegram: null
        });
    }

    const regularEligibleCount = healthEligibleItems.filter(item => !MANAGED_WHITE_LIST_RE.test(String(item?.id || ""))).length;
    const lteEligibleCount = healthEligibleItems.length - regularEligibleCount;
    console.log(`HEALTH AFTER RUSSIA GATE: ${healthEligibleItems.length}/${checked} candidates continue; regular=${regularEligibleCount} -> Heavy, LTE=${lteEligibleCount} -> exact-link Xray`);

    cursor = 0;
    managedItems.splice(0, managedItems.length, ...healthEligibleItems);
    const heavyChecked = managedItems.length;

    const workerCount = Math.min(HEALTH_CONCURRENCY, managedItems.length || 1);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    passed = healthResults.filter(result => result.ok).length;
    failed = healthResults.filter(result => !result.ok).length;

    const healthHistory = await updateHealthHistory(healthResults);
    const updateVpnPool = selectUpdateVpnPool(healthResults, healthHistory, 10);

    const qualifiedRegularCountries =
        buildCountryHealthPool(healthResults, false);
    // Keep a complete, hidden catalogue of the best regular members for every
    // eligible country. The Worker consumes it only when a matching managed
    // node is down; these entries never appear directly in user subscriptions.
    const managedFailoverCountries =
        buildCountryHealthPool(healthResults, false, true);
    const selectedCountries = qualifiedRegularCountries.filter(country =>
        !FALLBACK_ONLY_COUNTRIES.has(String(country.country || "").trim().toLowerCase())
    );
    const fallbackOnlyCountries = qualifiedRegularCountries.filter(country =>
        FALLBACK_ONLY_COUNTRIES.has(String(country.country || "").trim().toLowerCase())
    );

    // Germany remains health-checked and published to the internal catalogue,
    // but is not a visible regular location or Fast/Gaming candidate. It is
    // consumed by the Worker only when the corresponding managed ⭐ node fails.
    // Europe is a permanent visible location and counts toward Fast/Gaming.
    const featuredTargets = calculateFeaturedTargetCounts(
        selectedCountries.length + 1
    );

    console.log(
        `FEATURED TARGETS: eligibleLocations=${selectedCountries.length}; fallbackOnly=${fallbackOnlyCountries.length}; ` +
        `total=${featuredTargets.total}; fast=${featuredTargets.fast}; gaming=${featuredTargets.gaming}`
    );

    const featured = applyFeaturedRegularBadges(
        managedItems,
        healthResults,
        featuredTargets,
        selectedCountries
    );
    const featuredById = new Map(
        managedItems
            .filter(item => item && MANAGED_REGULAR_RE.test(String(item.id || "")))
            .map(item => [String(item.id), item])
    );
    const featuredFastIds = new Set(featured.fast.map(item => item.id));

    const selectedWhiteListCountries =
        buildCountryHealthPool(healthResults, true);

    const qualifiedCountryCount = qualifiedRegularCountries.length + selectedWhiteListCountries.length;
    if (initialManagedCandidateCount > 0 && qualifiedCountryCount === 0) {
        throw new Error(
            `No country passed publication policy: every published endpoint must pass Check-Host 2-of-2/3, a combined Check-Host + Globalping 2-of-3 gate, or Globalping 2-of-3 across three selected Russian locations. Existing generated pool is preserved.`
        );
    }

    console.log(
        `RUSSIA REACHABILITY POLICY: Check-Host live nodes=${ACTIVE_CHECK_HOST_RUSSIA_NODES.join(" + ") || "none"} ` +
        `(${ACTIVE_CHECK_HOST_GATE_QUORUM}/${ACTIVE_CHECK_HOST_RUSSIA_NODES.length || 0}); ` +
        `one-node mode=Check-Host 1 + Globalping 2, combined 2/3; no-node fallback=Globalping 2/3 across 3 dynamic locations; ` +
        `qualifiedCountries=${qualifiedCountryCount}; ` +
        `regular=${selectedCountries.length}; fallbackOnly=${fallbackOnlyCountries.length}; whitelist=${selectedWhiteListCountries.length}`
    );

    // Fast/Gaming reserve the entire country. A country may appear in exactly
    // one subscription section: Fast, Gaming, or ordinary.
    const featuredRegularFingerprints = new Set([
        ...featured.fast,
        ...featured.gaming,
    ].map(item => item.linkFingerprint).filter(Boolean));

    // A regular country has exactly one role in the subscription: ordinary,
    // Fast, or Gaming. Once a country is assigned to either featured role,
    // keep its ordinary location out of the published pool entirely.
    const featuredCountryKeys = new Set([
        ...featured.fast,
        ...featured.gaming,
    ]
        .map(item => String(item.country || '').trim().toLowerCase())
        .filter(Boolean));

    const selectedNormalCountries = selectedCountries
        .filter(country =>
            !featuredCountryKeys.has(
                String(country.country || '').trim().toLowerCase()
            )
        );

    assertFeaturedCountryPartition(
        featured,
        selectedNormalCountries
    );

    const selectedRegularFingerprints = new Set([
        ...featuredRegularFingerprints,
        ...selectedNormalCountries.flatMap(
            country => country.members.map(member => member.linkFingerprint)
        ),
        ...fallbackOnlyCountries.flatMap(
            country => country.members.map(member => member.linkFingerprint)
        ),
    ]);

    const selectedWhiteListFingerprints =
        new Set(
            selectedWhiteListCountries.flatMap(
                country => country.members.map(member => member.linkFingerprint)
            )
        );

    const selectedRegularIds =
        new Set(
            healthResults
                .filter(result =>
                    result.ok &&
                    !result.whiteList &&
                    selectedRegularFingerprints.has(result.linkFingerprint)
                )
                .map(result => result.id)
        );

    const selectedWhiteListIds =
        new Set(
            healthResults
                .filter(result =>
                    result.ok &&
                    result.whiteList &&
                    selectedWhiteListFingerprints.has(result.linkFingerprint)
                )
                .map(result => result.id)
        );

    for (const item of managedItems) {
        const id =
            String(item.id || "");

        if (MANAGED_WHITE_LIST_RE.test(id)) {
            if (selectedWhiteListIds.has(id)) {
                const result = healthResults.find(
                    candidate => candidate.id === id && candidate.ok
                );
                nextIndex.push({
                    ...item,
                    ...(result?.source ? { source: result.source } : {}),
                    ...(result?.retained ? { retained: true } : {}),
                    ...(result?.country
                        ? (() => {
                            const country = normalizeCountryName(result.country) || "Europe";
                            const flag = flagForCountry(country) || "🇪🇺";
                            return {
                                remarks: `${flag} 🏳️ LTE ${country}`,
                                country,
                                flag,
                            };
                        })()
                        : {}),
                    whiteList: true,
                });
            }
            continue;
        }

        if (selectedRegularIds.has(id)) {
            const result = healthResults.find(
                candidate => candidate.id === id
            );
            const source = String(result?.source || item?.source || "").trim();
            const country = normalizeCountryName(
                result?.country || item?.country || ""
            );
            const flag = country
                ? (flagForCountry(country) || "")
                : "";

            nextIndex.push({
                ...item,
                ...(source ? { source } : {}),
                ...(country ? { country } : {}),
                ...(flag ? { flag } : {}),
                ...(result?.retained ? { retained: true } : {}),
                ...(FALLBACK_ONLY_COUNTRIES.has(String(country || "").trim().toLowerCase()) ? { fallbackOnly: true } : {}),
            });
        }
    }

    const gamingAssignments =
        await buildGamingAssignments(
            selectedNormalCountries,
            healthResults,
            candidates,
            featuredTargets,
            featured.gaming
        );

    await writeGamingAssignments(
        gamingAssignments
    );

    await fs.writeFile(
        UPDATE_VPN_POOL_FILE,
        `${JSON.stringify({
            generatedAt: new Date().toISOString(),
            maxServers: 10,
            servers: updateVpnPool,
        }, null, 2)}\n`,
        "utf8"
    );

    await fs.writeFile(
        path.join(ROOT, 'config', 'source-recommendations.json'),
        `${JSON.stringify({
            generatedAt: new Date().toISOString(),
            fast: featured.fastMeta,
            gaming: featured.gamingMeta,
        }, null, 2)}\n`,
        'utf8'
    );

    const selectedRegularOrder = [
        ...featured.fast.map(item => item.id),
        ...featured.gaming.map(item => item.id),
        ...selectedNormalCountries.flatMap(
            country => country.members
                .filter(member => !featuredFastIds.has(member.id))
                .map(member => member.id)
        ),
        ...fallbackOnlyCountries.flatMap(country => country.members.map(member => member.id))
    ].filter((id, index, list) => list.indexOf(id) === index);

    const selectedWhiteListOrder =
        selectedWhiteListCountries.flatMap(
            country => country.members.map(member => member.id)
        );

    const regularById =
        new Map(
            nextIndex
                .filter(
                    item =>
                        MANAGED_REGULAR_RE.test(
                            String(item.id || "")
                        )
                )
                .map(
                    item => {
                        const featuredItem = featuredById.get(String(item.id));
                        if (!featuredItem) return [item.id, item];

                        return [
                            item.id,
                            {
                                ...item,
                                ...(featuredItem.featured
                                    ? { featured: featuredItem.featured }
                                    : {}),
                                ...(Number.isFinite(Number(featuredItem.featuredRank))
                                    ? { featuredRank: Number(featuredItem.featuredRank) }
                                    : {}),
                                ...(featuredItem.featured === 'fast' && featuredItem.remarks
                                    ? { remarks: featuredItem.remarks }
                                    : {})
                            }
                        ];
                    }
                )
        );

    // Preserve selected White List entries in their own map before the
    // output array is rebuilt. The previous implementation cleared
    // `nextIndex` and then attempted to read the White List items back from
    // that now-empty array, which silently dropped every selected LTE pool.
    const selectedWhiteListById =
        new Map(
            nextIndex
                .filter(
                    item =>
                        MANAGED_WHITE_LIST_RE.test(
                            String(item.id || "")
                        )
                )
                .map(
                    item => [
                        item.id,
                        item
                    ]
                )
        );

    const nonManaged =
        nextIndex.filter(
            item =>
                !isManagedSourceId(
                    item?.id
                )
        );

    nextIndex.length = 0;
    nextIndex.push(
        ...nonManaged,
        ...selectedRegularOrder
            .map(id => regularById.get(id))
            .filter(Boolean),
        ...selectedWhiteListOrder
            .map(id => selectedWhiteListById.get(id))
            .filter(Boolean)
    );

    const normalizedIndex =
        renumberIndex(
            nextIndex
        );

    const managedFailoverIndex = managedFailoverCountries.flatMap(country => {
        const countryName = normalizeCountryName(country.country) || String(country.country || "").trim();
        const flag = flagForCountry(countryName) || "🌐";
        return (Array.isArray(country.members) ? country.members : [])
            .filter(member => member?.ok !== false && member?.whiteList !== true && member?.link)
            .slice(0, MAX_SERVERS_PER_REGULAR_COUNTRY)
            .map(member => ({
                id: String(member.id || "").trim(),
                remarks: `${flag} ${countryName}`.replace(/\s+/gu, " ").trim(),
                link: String(member.link || "").trim(),
                source: String(member.source || "").trim(),
                country: countryName,
                flag,
                whiteList: false,
                ...(member.configFile ? { configFile: member.configFile } : {}),
                ...(member.sourceKind ? { sourceKind: member.sourceKind } : {})
            }))
            .filter(item => item.id && item.link);
    });

    const stageDir = path.join(
        ROOT,
        `.health-stage-${process.pid}`
    );
    const backupDir = `${LINKS_DIR}.health-backup-${process.pid}`;

    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.rm(backupDir, { recursive: true, force: true });
    await fs.cp(LINKS_DIR, stageDir, { recursive: true });

    // HAPP receives the display label from index.json. Keep generated managed
    // .link URIs purely technical by removing upstream URL fragments;
    // source remarks remain available only as metadata.
    for (const item of normalizedIndex) {
        if (!item || !isManagedSourceId(String(item.id || ""))) continue;

        const technicalLink = stripLinkRemark(item.link);
        if (!technicalLink) continue;

        item.link = technicalLink;

        const linkPath = path.join(stageDir, `${item.id}.link`);
        try {
            await fs.writeFile(
                linkPath,
                `${technicalLink}\n`,
                "utf8"
            );
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }

    const allowedManagedIds = new Set(
        [
            ...normalizedIndex,
            ...managedFailoverIndex
        ]
            .filter(item => isManagedSourceId(item?.id))
            .map(item => item.id)
    );

    const stagedFiles = await fs.readdir(
        stageDir,
        { withFileTypes: true }
    );

    for (const entry of stagedFiles) {
        if (
            !entry.isFile() ||
            (!entry.name.endsWith(".link") && !entry.name.endsWith(".json"))
        ) continue;

        const id = entry.name.replace(/\.(?:link|json)$/i, "");

        if (
            isManagedSourceId(id) &&
            !allowedManagedIds.has(id)
        ) {
            await fs.rm(
                path.join(stageDir, entry.name),
                { force: true }
            );
        }
    }

    await fs.writeFile(
        path.join(stageDir, "index.json"),
        `${JSON.stringify(
            normalizedIndex,
            null,
            2
        )}\n`,
        "utf8"
    );

    await fs.writeFile(
        path.join(stageDir, "managed-failover-index.json"),
        `${JSON.stringify(managedFailoverIndex, null, 2)}\n`,
        "utf8"
    );

    await fs.rename(LINKS_DIR, backupDir);

    try {
        await fs.rename(stageDir, LINKS_DIR);
    } catch (error) {
        await fs.rename(backupDir, LINKS_DIR);
        throw error;
    }

    await fs.rm(
        backupDir,
        {
            recursive: true,
            force: true
        }
    );

    const reportFile = path.join(ROOT, "source-report.json");
    let report = {};
    try {
        report = JSON.parse(await fs.readFile(reportFile, "utf8"));
    } catch {}

    report.healthCheck = {
        generatedAt: new Date().toISOString(),
        checked,
        passed,
        failed,
        concurrency: HEALTH_CONCURRENCY,
        targets: HEALTH_TARGET_URLS,
        minTargetPasses: HEALTH_MIN_TARGET_PASSES,
        independentSpeedCheck: {
            providers: INDEPENDENT_SPEED_PROVIDERS,
            timeoutMs: INDEPENDENT_SPEED_TIMEOUT_MS,
            minimumProviderPasses: INDEPENDENT_SPEED_PROVIDER_MIN_PASSES,
            minimumMedianKbps: INDEPENDENT_SPEED_MIN_MEDIAN_KBPS,
            mlabProbeScript: MLAB_PROBE_SCRIPT,
            mlabLocateUrl: MLAB_LOCATE_URL,
        },
        russiaReachability: {
            gatedNonLte: false,
            gatedAllManagedCandidates: true,
            lteDiagnosticOnly: false,
            checkHostNodes: Array.isArray(gateReport?.checkHostNodes)
                ? gateReport.checkHostNodes
                : CHECK_HOST_RUSSIA_NODES,
            primaryCheckHostNode: CHECKER_POLICY.primaryNode,
            primaryCheckHostNodes: CHECKER_POLICY.candidateNodes,
            countryRequiresPrimaryCheckHostPositive: false,
            endpointQuorumPolicy: "Discover currently published nodes from Check-Host /nodes/hosts. For 4–5 published nodes, check all and require 3 positive votes (3/4 or 3/5). For 2–3 published nodes, preserve the legacy 2-positive quorum. With exactly 1 operational node in an inventory of up to 3, combine one Check-Host vote and two dynamically selected Russian Globalping votes (2/3). With no usable Check-Host nodes, use Globalping 2/3 across 3 dynamically selected Russian locations.",
            checkHostTimeoutMs: CHECK_HOST_TIMEOUT_MS,
            checkHostPollingMs: CHECK_HOST_POLL_MS,
            checkHostMaxPollingMs: CHECK_HOST_MAX_POLL_MS,
            checkHostCreateMinIntervalMs: CHECK_HOST_CREATE_MIN_INTERVAL_MS,
            checkHostResultMinIntervalMs: CHECK_HOST_RESULT_MIN_INTERVAL_MS,
            checkHostConcurrency: CHECK_HOST_CONCURRENCY,
            globalpingDiagnosticOnly: false,
            lteXrayAttempts: LTE_XRAY_ATTEMPTS,
            lteXrayTargets: LTE_XRAY_TARGET_URLS,
            lteXraySpeedFallback: LTE_XRAY_SPEED_FALLBACK_URL,
            russiaGatePassed,
            russiaGateFailures,
            russiaGatePending,
            russiaGateBudgetSkipped,
            russiaGatePolicySkipped,
            policy: "Russia Gate is shared by regular and LTE/whitelist candidates. With two or three operational Check-Host nodes it requires two positive Check-Host responses (2/2 or 2/3). With exactly one operational Check-Host node, it combines that node with two dynamic Russian Globalping locations and requires 2/3 total positive votes. With no operational Check-Host nodes, it uses Globalping 2/3 across three dynamic Russian locations. Known Globalping quota shortages and explicit target-policy rejections are deliberate exclusions from the current generation, not reachability failures; provider outages and inconclusive results still block publication and preserve the last committed pool. Globalping target-policy exclusions are bounded to a small share of the fallback workset so a systemic rejection cannot publish a depleted pool. After Russia Gate, LTE/whitelist candidates undergo exact-link Xray validation (with a bounded Cloudflare download fallback) and no additional Globalping pass. Regular servers continue through the existing local TCP + Xray + HTTPS diagnostics + independent multi-provider speed + gaming pipeline."
        },
        gamingCriteria: {
            minKbps:
                GAMING_MIN_KBPS,
            maxLatencyMs:
                GAMING_MAX_LATENCY_MS,
            maxLatencySpreadMs:
                GAMING_MAX_LATENCY_SPREAD_MS,
            minQualityPasses:
                GAMING_MIN_QUALITY_PASSES,
            maxServersPerCountry:
                GAMING_SERVERS_PER_COUNTRY,
            backupMaxLatencyMs:
                GAMING_BACKUP_MAX_LATENCY_MS,
            backupMaxLatencySpreadMs:
                GAMING_BACKUP_MAX_LATENCY_SPREAD_MS,
            backupMinQualityPasses:
                GAMING_BACKUP_MIN_QUALITY_PASSES,
        },
        quarantine: {
            durationMinutes: 90,
            policy: "failed endpoints are hidden from the active subscription immediately, but are not permanently blacklisted and may return after a later successful health check",
        },
        results: healthResults,
    };
    report.finalManagedServers = normalizedIndex.filter(item => isManagedSourceId(item?.id)).length;

    const finalFingerprints = new Set(
        normalizedIndex
            .filter(item => isManagedSourceId(item?.id))
            .map(item => fingerprintLink(item.link || ""))
            .filter(Boolean)
    );

    const removedByHealth = healthResults.filter(
        item => !item.ok
    );

    report.stageComparison = {
        candidatesBeforeHealthCheck:
            report.totalBeforeHealthCheck ?? 0,
        checked,
        healthPassed:
            passed,
        healthFailed:
            failed,
        finalManagedServers:
            report.finalManagedServers,
        removedByHealthCheck:
            removedByHealth,
        finalLinkFingerprints:
            [...finalFingerprints],
        maxVisibleCountries:
            MAX_VISIBLE_COUNTRIES,
        countryPoolSize:
            COUNTRY_POOL_SIZE,
        selectedCountries:
            selectedCountries.map(
                country => ({
                    country: country.country,
                    members: country.members.map(member => ({
                        id: member.id,
                        kbps: Number(member.quality?.kbps) || 0
                    })),
                    score: country.countryScore
                })
            ),
        fallbackOnlyCountries:
            fallbackOnlyCountries.map(
                country => ({
                    country: country.country,
                    members: country.members.map(member => ({
                        id: member.id,
                        kbps: Number(member.quality?.kbps) || 0
                    })),
                    score: country.countryScore
                })
            ),
        selectedNormalCountries:
            selectedNormalCountries.map(
                country => ({
                    country: country.country,
                    members: country.members.map(member => ({
                        id: member.id,
                        kbps: Number(member.quality?.kbps) || 0
                    })),
                    score: country.countryScore
                })
            ),
        featuredCountryAssignments: {
            fast: [...new Set(
                featured.fast
                    .map(item => String(item.country || '').trim())
                    .filter(Boolean)
            )],
            gaming: [...new Set(
                featured.gaming
                    .map(item => String(item.country || '').trim())
                    .filter(Boolean)
            )],
        },
        selectedWhiteListCountries:
            selectedWhiteListCountries.map(
                country => ({
                    country: country.country,
                    members: country.members.map(member => ({
                        id: member.id,
                        kbps: Number(member.quality?.kbps) || 0
                    })),
                    score: country.countryScore
                })
            ),
        gaming:
            gamingAssignments,
        updateVpnPool:
            updateVpnPool.map(item => ({
                id: item.id,
                country: item.country,
                score: item.score,
                stabilityScore: item.stabilityScore,
                consecutiveHealthyCycles: item.consecutiveHealthyCycles,
                successRate: item.successRate,
                recentFailures: item.recentFailures,
                currentHealth: item.currentHealth,
            })),
    };

    const byReason = new Map();
    const bySource = new Map();
    const byCountry = new Map();
    for (const item of healthResults) {
        if (!item.ok) {
            const key = item.reason || "unknown";
            byReason.set(key, (byReason.get(key) || 0) + 1);
        }
        const sourceKey = item.source || "retained/manual";
        const sourceRow = bySource.get(sourceKey) || { checked: 0, passed: 0, failed: 0 };
        sourceRow.checked += 1;
        sourceRow[item.ok ? "passed" : "failed"] += 1;
        bySource.set(sourceKey, sourceRow);
        const countryKey = item.country || "Unknown";
        const countryRow = byCountry.get(countryKey) || { checked: 0, passed: 0, failed: 0 };
        countryRow.checked += 1;
        countryRow[item.ok ? "passed" : "failed"] += 1;
        byCountry.set(countryKey, countryRow);
    }
    report.healthCheckBySource = Object.fromEntries(
        [...bySource.entries()].map(([key, value]) => [key, value])
    );
    report.healthCheckByCountry = Object.fromEntries(
        [...byCountry.entries()].map(([key, value]) => [key, value])
    );

    // Human-facing source stats: exactly three numbers per source.
    // `slot` is the processing slot (the LAST number in SOURCE_URL..._<slot>).
    // The prefix is retained as the operator-facing source identifier.
    const sourceLabels = new Set([
        ...(report.sourceFetches || []).map(row => row.label),
        ...Object.keys(report.healthCheckBySource || {}),
        ...Object.keys(report.sourceCandidateCounts || {}),
    ]);

    const sourceStats = [...sourceLabels]
        .filter(Boolean)
        .filter(label => label !== "retained" && label !== "retained/manual")
        .map(label => {
            const match = /^SOURCE_URL(?:([0-9]+))?_(\d+)$/i.exec(label);
            const slot = match ? Number(match[2]) : null;
            const origin = match?.[1] ? Number(match[1]) : null;
            const fetchRow = (report.sourceFetches || []).find(row => row.label === label);
            const fetched = Number(
                report.sourceCandidateCounts?.[label]?.raw ??
                fetchRow?.rawCount ??
                0
            ) || 0;
            const alive = Number(report.healthCheckBySource?.[label]?.passed || 0);
            const final = normalizedIndex.filter(item =>
                isManagedSourceId(item?.id) &&
                item.source === label
            ).length;

            return {
                label,
                slot,
                origin,
                name: fetchRow?.originName || formatSourceOrigin(fetchRow?.url),
                fetched,
                alive,
                final,
                failedToFetch: fetchRow?.status === "failed",
            };
        })
        .sort((a, b) => {
            const as = Number.isFinite(a.slot) ? a.slot : 999;
            const bs = Number.isFinite(b.slot) ? b.slot : 999;
            if (as !== bs) return as - bs;
            return a.label.localeCompare(b.label);
        });

    report.sourceStats = sourceStats;

    const readmeLines = [
        "# VPN source report",
        "",
        `Последнее обновление: ${new Date().toISOString()}`,
        "",
        "Статистика **по каждому источнику отдельно**: **взяли → живы → в итоговом пуле**.",
        "",
        `🧠 Из памяти предыдущего пула сохранено: **${report.retainedFromPreviousPool ?? 0}** серверов.`,
        "",
        "## Источники",
        "",
        "| Секрет | Источник | Слот | Взяли | Живы | В итоговом пуле | Состояние |",
        "|---|---|---:|---:|---:|---:|---|",
    ];

    for (const row of sourceStats) {
        const failed = row.failedToFetch;
        const attention = failed || (row.fetched > 0 && row.alive === 0) ? "⚠️" : "✅";
        const slot = Number.isFinite(row.slot) ? row.slot : "?";
        readmeLines.push(
            `| **${row.label}** | ${row.name || "—"} | ${slot} | ${row.fetched} | ${row.alive} | ${row.final} | ${attention} |`
        );
    }

    if (!sourceStats.length) {
        readmeLines.push("| — | — | 0 | 0 | 0 | ⚠️ нет настроенных источников |");
    }

    try {
        const gateReportForReadme = JSON.parse(await fs.readFile(RUSSIA_GATE_FILE, "utf8"));
        const mode = String(gateReportForReadme?.checkerMode || "").trim();
        const modeLabel = mode.startsWith("checkhost-1-plus-globalping-2")
            ? "Check-Host + Globalping (2/3)"
            : mode.startsWith("checkhost-")
                ? `Check-Host ${mode.replace("checkhost-", "").replace("-of-", "/")}`
                : mode === "globalping-fallback"
                    ? "Globalping 2/3"
                    : mode === "skipped" ? "ПРОПУЩЕН (⚠️)" : "недоступен (⚠️)";
        readmeLines.push("", "## 🇷🇺 Russia Gate", "", `**Режим:** ${modeLabel}.`);
        if (gateReportForReadme?.warning) readmeLines.push(`**Предупреждение:** ${gateReportForReadme.warning}`);
        readmeLines.push(
            `Кандидатов в обработке: **${Number(gateReportForReadme.requiredCandidates || 0)}**; ` +
            `прошли: **${Number(gateReportForReadme.allowedCandidates || 0)}**; ` +
            `не прошли проверку: **${Number(gateReportForReadme.failedCandidates || 0)}**; ` +
            `исключены из-за квоты: **${Number(gateReportForReadme.skippedCandidates || 0)}**; ` +
            `pending: **${Math.max(0, Number(gateReportForReadme.requiredCandidates || 0) - Number(gateReportForReadme.allowedCandidates || 0) - Number(gateReportForReadme.failedCandidates || 0) - Number(gateReportForReadme.skippedCandidates || 0))}**.`,
            "",
            "| Russian checker | Проверок | Reachable | Inconclusive | Timeout | 429 | Другие ошибки |",
            "|---|---:|---:|---:|---:|---:|---:|"
        );
        for (const stat of Array.isArray(gateReportForReadme.nodeStats) ? gateReportForReadme.nodeStats : []) {
            readmeLines.push(`| ${stat.node} | ${stat.candidateChecks || 0} | ${stat.reachable || 0} | ${stat.inconclusive || 0} | ${stat.timeouts || 0} | ${stat.rateLimited || 0} | ${stat.otherErrors || 0} |`);
        }
        if (!Array.isArray(gateReportForReadme.nodeStats) || gateReportForReadme.nodeStats.length === 0) {
            readmeLines.push("| — | 0 | 0 | 0 | 0 | 0 | 0 |");
        }
    } catch {
        // Russia Gate report is optional for older repositories/runs.
    }

    readmeLines.push(
        "",
        "## Правила слотов",
        "",
        "**Слоты 1–8** — обычные источники.",
        "**Слоты 9–15** — whitelist / LTE-источники.",
        "",
        "У имени секрета может быть произвольный номер источника перед последним `_`: например, `SOURCE_URL1_1`, `SOURCE_URL15_1`, `SOURCE_URL20_2`. **Последнее число — единственное, которое определяет слот.**",
        "",
        "Для обычных источников дополнительно работает автоматическое распознавание whitelist по текущим ключевым словам: если найден такой конкретный сервер, он уходит в LTE-пул сам по себе; весь источник целиком whitelist-источником не становится.",
    );
    await fs.writeFile(path.join(ROOT, "README.md"), `${readmeLines.join("\n")}\n`, "utf8");

    if (process.env.GITHUB_STEP_SUMMARY) {
        const lines = [
            "## Source refresh report",
            `- Sources: ${report.sourceCount ?? "?"} / configured ${report.configuredSourceCount ?? "?"}`,
            `- Raw entries: ${report.totalRawEntries ?? "?"}`,
            `- Parsed before dedupe: ${report.freshBeforeDedupe ?? "?"}`,
            `- After dedupe: ${report.afterDedupe ?? "?"}`,
            `- Fresh regular / whitelist: ${report.freshRegular ?? "?"} / ${report.freshWhiteList ?? "?"}`,
            `- Retained from previous pool: ${report.retainedFromPreviousPool ?? "?"}`,
            `- Before health-check: ${report.totalBeforeHealthCheck ?? "?"}`,
            `- Health-check: **${passed} passed / ${failed} failed**`,
            `- Regular: local TCP (TCP only) + Xray + measured connection-latency gate + independent speed providers + Gaming metrics`,
            `- LTE: Russia Gate + exact-link Xray (${LTE_XRAY_ATTEMPTS} attempt(s); Cloudflare fallback); no post-Xray Globalping pass`,
            `- Independent speed providers for regular servers: ${INDEPENDENT_SPEED_PROVIDERS.map(provider => provider.label).join(", ")}`,
            `- Regular speed rule: ${INDEPENDENT_SPEED_PROVIDER_MIN_PASSES}/${INDEPENDENT_SPEED_PROVIDERS.length} providers + median >= ${INDEPENDENT_SPEED_MIN_MEDIAN_KBPS} KB/s`,
            `- Synthetic HTTPS targets are diagnostics only; measured connection latency and independent speed are hard eligibility gates`,
            `- Independent speed tests run sequentially per candidate; candidates remain globally concurrent via the speed limiter`,
            `- Temporary quarantine: 90 minutes after a failed health check`,
            `- Final managed servers: **${report.finalManagedServers}**`,
        ];
        if (Array.isArray(report.sourceFailures) && report.sourceFailures.length) {
            lines.push("", "### Source fetch failures");
            for (const failure of report.sourceFailures) {
                lines.push(`- **${failure.label}** — ${failure.message}`);
            }
        }
        if (Array.isArray(report.sourceChanges) && report.sourceChanges.length) {
            lines.push("", "### Source URL changes (fingerprints)");
            for (const change of report.sourceChanges) {
                lines.push(`- **${change.label}** — ${change.previous} → ${change.current}`);
            }
        }
        if (byReason.size) {
            lines.push("", "### Health failures");
            for (const [reason, count] of byReason) lines.push(`- ${count} × ${reason}`);
        }
        await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
    }

    await fs.writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await fs.writeFile(HEALTH_REPORT_FILE, `${JSON.stringify({
        generatedAt: report.healthGeneratedAt,
        generationId: report.generationId,
        manifestSha256: report.manifestSha256,
        candidates: report.totalBeforeHealthCheck ?? report.stageComparison?.candidatesBeforeHealthCheck ?? 0,
        checked,
        passed,
        failed,
        healthCheckBySource: report.healthCheckBySource || {},
        healthCheckByCountry: report.healthCheckByCountry || {},
        failureReasons: Object.fromEntries([...byReason.entries()]),
        finalManagedServers: report.finalManagedServers ?? 0,
        results: healthResults,
    }, null, 2)}\n`, "utf8");

    console.log(
        `Source health check complete: ${passed} passed, ${failed} removed.`
    );
}

main().catch(
    error => {
        console.error(
            `Source health check failed: ${error.message}`
        );

        process.exitCode =
            1;
    }
);
