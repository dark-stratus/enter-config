import net from "node:net";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function normalizeLocationName(value) {
    return String(value || "")
        .trim()
        .toLowerCase()
        .replaceAll("ё", "е")
        .replace(/\s+/g, " ");
}

const CORE_CITIES = new Set([
    "moscow",
    "moscow city",
    "saint petersburg",
    "st petersburg",
    "st. petersburg",
    "санкт-петербург",
]);

const RUSSIA_GATE_FALLBACK_CITIES = Object.freeze([
    "Ufa", "Samara", "Perm", "Kazan", "Novosibirsk", "Rostov-on-Don",
    "Nizhny Novgorod", "Voronezh", "Chelyabinsk", "Yekaterinburg", "Tyumen", "Omsk",
]);

function endpointKey(link) {
    const url = new URL(String(link || "").trim());
    const host = url.hostname.toLowerCase();
    const port = Number(url.port || 443);
    return `tcp|${host}|${port}`;
}

function isEligibleLteTcp(result) {
    return Boolean(result?.whiteList) && Boolean(result?.ok) &&
        !["hysteria", "hysteria2", "tuic"].includes(String(result?.protocol || "").toLowerCase());
}

async function requestJson(url, options, timeoutMs, attempts = 3) {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                ...options,
                signal: controller.signal,
                headers: {
                    accept: "application/json",
                    "user-agent": "EscapeVPN-config-health/1.0",
                    ...(options?.headers || {}),
                },
            });
            const text = await response.text();
            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch {
                data = null;
            }
            if (!response.ok) {
                const error = new Error(`HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
                error.status = response.status;
                error.apiErrorType = String(data?.error?.type || "");
                error.apiErrorMessage = String(data?.error?.message || "");
                error.apiErrorParams = data?.error?.params && typeof data.error.params === "object"
                    ? data.error.params
                    : {};
                const retryAfter = Number(response.headers.get("retry-after"));
                if (Number.isFinite(retryAfter)) error.retryAfterMs = retryAfter * 1000;
                throw error;
            }
            return data;
        } catch (error) {
            lastError = error;
            const status = Number(error?.status || 0);
            const transient = status === 429 || status === 408 || status >= 500 ||
                /abort|timeout|timed out|fetch failed|network/i.test(String(error?.message || ""));
            if (!transient || attempt >= attempts) break;
            const retryAfter = Number(error?.retryAfterMs);
            await sleep(Number.isFinite(retryAfter) ? Math.min(15000, Math.max(1000, retryAfter)) : 1000 * attempt);
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastError || new Error("Globalping request failed");
}

function isGlobalpingTargetPolicyRejection(error) {
    if (Number(error?.status) !== 400) return false;
    if (error?.apiErrorType && error.apiErrorType !== "validation_error") return false;

    // Globalping puts this target-specific rejection in error.params.target.
    // Do not infer a blacklist from a generic HTTP 400 or a free-form message.
    return /blacklisted address or domain/i.test(String(error?.apiErrorParams?.target || ""));
}

export function chooseLteGateCities(probes, cityLimit = 3, preferEyeball = true) {
    const byCity = new Map();
    for (const probe of Array.isArray(probes) ? probes : []) {
        const location = probe?.location || {};
        if (String(location.country || "").toUpperCase() !== "RU") continue;
        const city = String(location.city || "").trim();
        if (!city) continue;
        const key = normalizeLocationName(city);
        if (CORE_CITIES.has(key)) continue;
        const status = String(probe?.status || "online").trim().toLowerCase();
        if (status && !["online", "available", "active"].includes(status)) continue;
        const tags = new Set(Array.isArray(probe?.tags) ? probe.tags.map(tag => String(tag).trim().toLowerCase()) : []);
        const eyeball = tags.has("eyeball-network") && !tags.has("datacenter-network");
        const row = byCity.get(key) || { city, count: 0, eyeball: 0 };
        row.count += 1;
        if (eyeball) row.eyeball += 1;
        byCity.set(key, row);
    }

    const ranked = [...byCity.values()].sort((a, b) =>
        b.eyeball - a.eyeball || b.count - a.count || a.city.localeCompare(b.city)
    );
    const preferred = preferEyeball ? ranked.filter(row => row.eyeball > 0) : ranked;
    const selected = preferred.slice(0, cityLimit).map(row => ({
        ...row,
        requireEyeball: Boolean(preferEyeball && row.eyeball > 0),
    }));
    const used = new Set(selected.map(row => normalizeLocationName(row.city)));

    // Fill missing slots from other live Russian probes. The per-city result
    // is still independently validated after Globalping completes the MTR.
    if (selected.length < cityLimit) {
        for (const row of ranked) {
            const key = normalizeLocationName(row.city);
            if (used.has(key)) continue;
            selected.push({ ...row, requireEyeball: false, selectionSource: "live-inventory" });
            used.add(key);
            if (selected.length >= cityLimit) break;
        }
    }

    // If live probe inventory is unavailable/incomplete, try three (or more,
    // for the LTE gate) ordinary Russian city candidates without an eyeball tag.
    if (selected.length < cityLimit) {
        for (const city of RUSSIA_GATE_FALLBACK_CITIES) {
            const key = normalizeLocationName(city);
            if (used.has(key)) continue;
            selected.push({ city, count: 0, eyeball: 0, requireEyeball: false, selectionSource: "fallback-candidate" });
            used.add(key);
            if (selected.length >= cityLimit) break;
        }
    }
    return selected;
}


// Russia Gate uses the live Globalping inventory rather than a hard-coded
// preferred-city list. Online eyeball probe counts are the best available
// lightweight quality signal from /probes; if fewer than three such cities
// exist, fill the remaining slots from any other live Russian cities.
export function chooseRussiaGateCities(probes, cityLimit = 3) {
    const byCity = new Map();
    for (const probe of Array.isArray(probes) ? probes : []) {
        const location = probe?.location || {};
        if (String(location.country || "").toUpperCase() !== "RU") continue;
        const city = String(location.city || "").trim();
        const key = normalizeLocationName(city);
        if (!key) continue;
        const status = String(probe?.status || "online").trim().toLowerCase();
        if (status && !["online", "available", "active"].includes(status)) continue;
        const tags = new Set(Array.isArray(probe?.tags)
            ? probe.tags.map(tag => String(tag).trim().toLowerCase())
            : []);
        const eyeball = tags.has("eyeball-network") && !tags.has("datacenter-network");
        const row = byCity.get(key) || { city, availableProbes: 0, eyeballProbes: 0 };
        row.availableProbes += 1;
        if (eyeball) row.eyeballProbes += 1;
        byCity.set(key, row);
    }

    const ranked = [...byCity.values()].sort((a, b) =>
        b.eyeballProbes - a.eyeballProbes ||
        b.availableProbes - a.availableProbes ||
        a.city.localeCompare(b.city)
    );
    const selected = ranked
        .filter(row => row.eyeballProbes > 0)
        .slice(0, cityLimit)
        .map(row => ({ ...row, requireEyeball: true }));
    const used = new Set(selected.map(row => normalizeLocationName(row.city)));

    if (selected.length < cityLimit) {
        for (const row of ranked) {
            const key = normalizeLocationName(row.city);
            if (used.has(key)) continue;
            selected.push({ ...row, requireEyeball: false, selectionSource: "live-inventory" });
            used.add(key);
            if (selected.length >= cityLimit) break;
        }
    }

    // If the probe inventory is unavailable or incomplete, the request still
    // tries three ordinary Russian locations. A result counts only when
    // Globalping returns a valid probe from that exact city.
    if (selected.length < cityLimit) {
        for (const city of RUSSIA_GATE_FALLBACK_CITIES) {
            const key = normalizeLocationName(city);
            if (used.has(key)) continue;
            selected.push({ city, availableProbes: 0, eyeballProbes: 0, requireEyeball: false, selectionSource: "fallback-candidate" });
            used.add(key);
            if (selected.length >= cityLimit) break;
        }
    }
    return selected;
}

export function classifyRussiaGlobalpingVotes(cityRows, requiredDistinctCities = 2) {
    const uniqueCount = rows => new Set(
        rows.map(row => normalizeLocationName(row?.requestedCity || row?.city)).filter(Boolean)
    ).size;
    const rows = Array.isArray(cityRows) ? cityRows : [];
    const requestedCities = uniqueCount(rows);
    const validReachedCities = uniqueCount(rows.filter(row => row?.validReached));
    const validCompletedCities = uniqueCount(rows.filter(row => row?.validCompleted));
    const unresolvedCities = Math.max(0, requestedCities - validCompletedCities);
    const maximumPossibleReachedCities = validReachedCities + unresolvedCities;
    const enoughPositiveVotes = validReachedCities >= requiredDistinctCities;
    // Missing probes are not negative votes. A negative verdict is final only
    // when even every unresolved requested location succeeding cannot meet quorum.
    const serviceFailure = !enoughPositiveVotes && maximumPossibleReachedCities >= requiredDistinctCities;
    return {
        requestedCities,
        validReachedCities,
        validCompletedCities,
        unresolvedCities,
        maximumPossibleReachedCities,
        serviceFailure,
        verdict: enoughPositiveVotes
            ? "PASS-GLOBALPING"
            : serviceFailure ? "UNKNOWN-GLOBALPING" : "FAIL-GLOBALPING",
    };
}

/**
 * Combine one Check-Host node and two independent Globalping city probes into
 * a single 2-of-3 Russia Gate decision. Missing/invalid provider evidence is
 * unknown, never silently counted as a negative vote.
 */
export function classifyRussiaHybridVotes(checkHostResult, cityRows) {
    const checkHostRows = Array.isArray(checkHostResult?.results)
        ? checkHostResult.results
        : [];
    let checkHostVote = "unknown";

    if (checkHostRows.some(row => row?.reachable === true || row?.udpUsable === true)) {
        checkHostVote = "positive";
    } else if (
        checkHostRows.length > 0 &&
        !checkHostResult?.unavailable &&
        checkHostRows.every(row => row && row.inconclusive !== true)
    ) {
        checkHostVote = "negative";
    }

    const globalpingVotes = (Array.isArray(cityRows) ? cityRows : []).map(row => {
        if (!row?.validProbe || !row?.validCompleted) return "unknown";
        return row.validReached ? "positive" : "negative";
    });
    while (globalpingVotes.length < 2) globalpingVotes.push("unknown");

    const votes = [checkHostVote, ...globalpingVotes.slice(0, 2)];
    const positiveVotes = votes.filter(vote => vote === "positive").length;
    const negativeVotes = votes.filter(vote => vote === "negative").length;
    const unknownVotes = votes.filter(vote => vote === "unknown").length;
    const maxPossiblePositiveVotes = positiveVotes + unknownVotes;
    const verdict = positiveVotes >= 2
        ? "PASS-HYBRID"
        : maxPossiblePositiveVotes < 2
            ? "FAIL-HYBRID"
            : "UNKNOWN-HYBRID";

    return {
        verdict,
        votes,
        checkHostVote,
        globalpingVotes: globalpingVotes.slice(0, 2),
        positiveVotes,
        negativeVotes,
        unknownVotes,
        requiredPositiveVotes: 2,
        totalVotes: 3,
    };
}

function buildMeasurementOptions(host, port, transport = "tcp") {
    return {
        protocol: String(transport).toLowerCase() === "udp" ? "UDP" : "TCP",
        port,
        packets: 3,
        ...(net.isIP(host) === 0 ? { ipVersion: 4 } : {}),
    };
}

function reachedTarget(row, targetHost) {
    const result = row?.result || {};
    if (String(result.status || "").toLowerCase() !== "finished") return false;
    const target = String(result.resolvedAddress || targetHost || "").trim().toLowerCase();
    if (!target) return false;
    const raw = String(result.rawOutput || "");
    if (/destination host unreachable|network unreachable|no route to host/i.test(raw)) return false;

    const hops = Array.isArray(result.hops) ? result.hops : [];
    const finalHop = [...hops].reverse().find(hop => {
        const address = String(hop?.resolvedAddress || "").trim().toLowerCase();
        return address && (address === target || address === String(targetHost || "").trim().toLowerCase());
    });
    if (finalHop) {
        const loss = Number(finalHop?.stats?.loss);
        return !Number.isFinite(loss) || loss < 100;
    }

    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return Boolean(escaped && new RegExp(escaped, "i").test(raw));
}

async function getLimits(apiBase, token, timeoutMs) {
    const data = await requestJson(
        `${apiBase}/limits`,
        token ? { headers: { authorization: `Bearer ${token}` } } : {},
        timeoutMs,
    );
    const create = data?.rateLimit?.measurements?.create || data?.rateLimits?.measurements?.create || {};
    const remaining = Number(create.remaining);
    const limit = Number(create.limit);
    const reset = Number(create.reset);
    return {
        remaining: Number.isFinite(remaining) ? remaining : null,
        limit: Number.isFinite(limit) ? limit : null,
        resetSeconds: Number.isFinite(reset) ? reset : null,
    };
}

async function getProbes(apiBase, token, timeoutMs) {
    const data = await requestJson(
        `${apiBase}/probes`,
        token ? { headers: { authorization: `Bearer ${token}` } } : {},
        timeoutMs,
    );
    return Array.isArray(data) ? data : (Array.isArray(data?.probes) ? data.probes : []);
}

async function runMeasurement(
    apiBase,
    token,
    endpoint,
    cities,
    timeoutMs,
    pollMs,
    mtrTimeoutSeconds,
    { transport = "tcp", requiredDistinctCities = 2, strictResultStatus = false } = {}
) {
    const url = new URL(String(endpoint.link || "").trim());
    const host = url.hostname;
    const port = Number(url.port || 443);
    const locations = cities.map(city => ({
        country: "RU",
        city: city.city,
        ...(city.requireEyeball ? { tags: ["eyeball-network"] } : {}),
        limit: 1,
    }));
    const body = {
        type: "mtr",
        target: host,
        timeout: mtrTimeoutSeconds,
        locations,
        measurementOptions: buildMeasurementOptions(host, port, transport),
    };

    const created = await requestJson(
        `${apiBase}/measurements`,
        {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
        },
        timeoutMs,
    );
    const measurementId = String(created?.id || "").trim();
    if (!measurementId) throw new Error("Globalping response has no measurement id");

    const startedAt = Date.now();
    let data = null;
    while (Date.now() - startedAt <= timeoutMs) {
        await sleep(pollMs);
        data = await requestJson(
            `${apiBase}/measurements/${encodeURIComponent(measurementId)}`,
            token ? { headers: { authorization: `Bearer ${token}` } } : {},
            timeoutMs,
        );
        const status = String(data?.status || "").toLowerCase();
        if (status && !["pending", "in-progress", "running"].includes(status)) break;
    }

    const finalStatus = String(data?.status || "").toLowerCase();
    if (["", "pending", "in-progress", "running"].includes(finalStatus)) {
        return {
            verdict: "UNKNOWN-GLOBALPING",
            measurementId,
            error: `measurement ${measurementId} did not finish before timeout`,
            serviceFailure: true,
            cities: [],
            validReachedCities: 0,
        };
    }

    if (strictResultStatus && finalStatus !== "finished") {
        return {
            verdict: "UNKNOWN-GLOBALPING",
            measurementId,
            error: `measurement ${measurementId} finished with status ${finalStatus}`,
            serviceFailure: true,
            cities: [],
            validReachedCities: 0,
        };
    }

    const results = Array.isArray(data?.results) ? data.results : [];
    // API result order is not part of the location-selection contract. Match
    // probes by their actual city so a reordered response cannot invalidate a
    // good check or attribute one city's result to another.
    const resultsByCity = new Map();
    for (const row of results) {
        const probe = row?.probe || {};
        const city = String(probe.city || probe.location?.city || "").trim();
        const key = normalizeLocationName(city);
        if (key && !resultsByCity.has(key)) resultsByCity.set(key, row);
    }

    const cityRows = cities.map(requestedCity => {
        const row = resultsByCity.get(normalizeLocationName(requestedCity.city)) || {};
        const probe = row?.probe || {};
        const actualCity = String(probe.city || probe.location?.city || "").trim();
        const country = String(probe.country || probe.location?.country || "").toUpperCase();
        const tags = Array.isArray(probe.tags) ? probe.tags.map(String) : [];
        const normalizedTags = new Set(tags.map(tag => tag.trim().toLowerCase()));
        const cityMatches = normalizeLocationName(actualCity) === normalizeLocationName(requestedCity.city);
        const countryMatches = country === "RU";
        const eyeballMatches = normalizedTags.has("eyeball-network") && !normalizedTags.has("datacenter-network");
        const validProbe = cityMatches && countryMatches && (!requestedCity.requireEyeball || eyeballMatches);
        const resultStatus = String(row?.result?.status || "").toLowerCase();
        const targetFailure = resultStatus === "failed" &&
            String(row?.result?.failureSource || "").toLowerCase() === "target";
        const providerFailure = !validProbe || (resultStatus !== "finished" && !targetFailure);
        const reached = resultStatus === "finished" && reachedTarget(row, host);
        return {
            requestedCity: requestedCity.city,
            city: actualCity,
            country,
            network: probe.network || probe.location?.network || "",
            tags,
            status: resultStatus || "unknown",
            failureSource: row?.result?.failureSource || "",
            reachedTarget: reached,
            validProbe,
            validCompleted: validProbe && (resultStatus === "finished" || targetFailure),
            validReached: validProbe && reached,
            providerFailure,
            resolvedAddress: row?.result?.resolvedAddress || "",
            finalHopLoss: Number([...((row?.result?.hops) || [])].at(-1)?.stats?.loss),
        };
    });

    // One missing location must not invalidate two independent positive votes.
    // Missing locations remain unknown until they can no longer satisfy quorum.
    const quorum = classifyRussiaGlobalpingVotes(cityRows, requiredDistinctCities);
    const {
        validReachedCities,
        validCompletedCities,
        unresolvedCities,
        maximumPossibleReachedCities,
        serviceFailure,
        verdict,
    } = quorum;
    return {
        verdict,
        measurementId,
        cities: cityRows,
        reachedCities: cityRows.filter(row => row.reachedTarget).length,
        validReachedCities,
        validCompletedCities,
        unresolvedCities,
        maximumPossibleReachedCities,
        requiredDistinctCities,
        selectedLocationCount: cities.length,
        serviceFailure,
        error: serviceFailure
            ? `Globalping returned ${validReachedCities}/${requiredDistinctCities} positive Russian location votes; ${unresolvedCities} location(s) remain unresolved (maximum possible: ${maximumPossibleReachedCities})`
            : "",
    };
}

export async function runGlobalpingStrictFallback({
    endpoints = [],
    enabled = true,
    apiBase = "https://api.globalping.io/v1",
    token = "",
    reserveTests = 20,
    cityLimit = 3,
    hybridCheckHostVotes = false,
    minCreateIntervalMs = 750,
    timeoutMs = 30000,
    pollMs = 700,
    mtrTimeoutSeconds = 12,
} = {}) {
    const requiredDistinctCities = 2;
    const normalizedCityLimit = Math.max(2, Math.min(3, Number(cityLimit) || 3));
    const targets = [...new Map(
        (Array.isArray(endpoints) ? endpoints : [])
            .filter(endpoint => endpoint?.key && endpoint?.link)
            .map(endpoint => [String(endpoint.key), {
                key: String(endpoint.key),
                link: String(endpoint.link),
                transport: String(endpoint.transport || "tcp").toLowerCase() === "udp" ? "udp" : "tcp",
                checkHost: endpoint.checkHost && typeof endpoint.checkHost === "object"
                    ? endpoint.checkHost
                    : null,
            }])
    ).values()];

    const diagnostic = {
        generatedAt: new Date().toISOString(),
        provider: "globalping",
        purpose: hybridCheckHostVotes
            ? "2-of-3 hybrid Russia Gate: one Check-Host node plus two dynamic Russian Globalping locations"
            : "2-of-3 Globalping fallback for unavailable Check-Host providers using dynamic Russian locations",
        enabled: Boolean(enabled),
        voteMode: hybridCheckHostVotes ? "one-check-host-plus-two-globalping" : "three-globalping-locations",
        requiredDistinctCities,
        requiredPositiveVotes: 2,
        totalVotes: 3,
        hybridCheckHostVotes: Boolean(hybridCheckHostVotes),
        selectedCities: [],
        cityCount: 0,
        requiredEndpoints: targets.length,
        availableEndpoints: null,
        plannedEndpoints: 0,
        attemptedEndpoints: 0,
        passedEndpoints: 0,
        failedEndpoints: 0,
        unknownEndpoints: 0,
        providerUnknownEndpoints: 0,
        skippedEndpoints: 0,
        policyRejectedEndpoints: 0,
        maxPolicyRejectedEndpoints: Math.max(1, Math.min(10, Math.floor(targets.length * 0.05))),
        policyExclusionLimitExceeded: false,
        budgetLimited: false,
        serviceAvailable: false,
        skippedReason: "",
        limits: null,
        endpoints: [],
    };
    const endpointResults = {};
    const setUnknownForRemaining = (reason, fromIndex = 0) => {
        for (const endpoint of targets.slice(fromIndex)) {
            if (endpointResults[endpoint.key]) continue;
            const row = {
                verdict: "UNKNOWN-GLOBALPING",
                globalpingVerdict: "UNKNOWN-GLOBALPING",
                serviceFailure: true,
                error: reason,
                validReachedCities: 0,
                cities: [],
                requiredDistinctCities,
                endpointKey: endpoint.key,
            };
            if (hybridCheckHostVotes) {
                const hybrid = classifyRussiaHybridVotes(endpoint.checkHost, []);
                row.hybridVote = hybrid;
                row.checkHostVote = hybrid.checkHostVote;
                row.verdict = hybrid.verdict;
            }
            endpointResults[endpoint.key] = row;
        }
    };
    const setBudgetSkippedForRemaining = (reason, fromIndex = 0) => {
        for (const endpoint of targets.slice(fromIndex)) {
            if (endpointResults[endpoint.key]) continue;
            endpointResults[endpoint.key] = {
                verdict: "SKIPPED-BUDGET",
                budgetSkipped: true,
                serviceFailure: false,
                error: reason,
                validReachedCities: 0,
                validCompletedCities: 0,
                cities: [],
                requiredDistinctCities,
                endpointKey: endpoint.key,
            };
        }
    };

    if (!enabled || !targets.length) {
        diagnostic.skippedReason = !enabled ? "disabled" : "no-fallback-endpoints";
        return { endpointResults, diagnostic };
    }
    if (!String(token || "").trim()) {
        diagnostic.skippedReason = "Globalping API token is not configured";
        setUnknownForRemaining(diagnostic.skippedReason);
        diagnostic.unknownEndpoints = targets.length;
        return { endpointResults, diagnostic };
    }

    let probes = [];
    let limits;
    let probeDiscoveryError = "";
    try {
        limits = await getLimits(apiBase, token, timeoutMs);
    } catch (error) {
        diagnostic.skippedReason = `Globalping limits failed: ${error?.message || String(error)}`;
        setUnknownForRemaining(diagnostic.skippedReason);
        diagnostic.unknownEndpoints = targets.length;
        return { endpointResults, diagnostic };
    }
    try {
        probes = await getProbes(apiBase, token, timeoutMs);
    } catch (error) {
        probeDiscoveryError = error?.message || String(error);
    }

    const selectedCities = chooseRussiaGateCities(probes, normalizedCityLimit);
    if (probeDiscoveryError) diagnostic.probeDiscoveryError = probeDiscoveryError;
    diagnostic.selectedCities = selectedCities;
    diagnostic.cityCount = selectedCities.length;
    diagnostic.selectionMode = selectedCities.some(city => city.selectionSource === "fallback-candidate")
        ? "fallback-candidate-locations-no-complete-live-inventory"
        : selectedCities.filter(city => city.requireEyeball).length === selectedCities.length
            ? "best-live-eyeball-inventory"
            : "best-live-eyeball-plus-other-live-russian-locations";
    diagnostic.limits = limits;
    if (selectedCities.length !== normalizedCityLimit) {
        diagnostic.skippedReason = `need-${normalizedCityLimit}-distinct-Russian-locations, found-${selectedCities.length}`;
        setUnknownForRemaining(diagnostic.skippedReason);
        diagnostic.unknownEndpoints = targets.length;
        return { endpointResults, diagnostic };
    }

    const remaining = Number(limits?.remaining);
    const availableEndpoints = Number.isFinite(remaining)
        ? Math.floor(Math.max(0, remaining - Math.max(0, Number(reserveTests) || 0)) / normalizedCityLimit)
        : 0;
    diagnostic.availableEndpoints = availableEndpoints;
    if (!Number.isFinite(remaining)) {
        diagnostic.skippedReason = "Globalping budget unavailable; endpoint results cannot be safely scheduled";
        setUnknownForRemaining(diagnostic.skippedReason);
        diagnostic.unknownEndpoints = targets.length;
        return { endpointResults, diagnostic };
    }

    const attemptCount = Math.min(targets.length, availableEndpoints);
    diagnostic.plannedEndpoints = attemptCount;
    diagnostic.budgetLimited = attemptCount < targets.length;
    if (diagnostic.budgetLimited) {
        diagnostic.skippedReason = `Globalping quota covers ${attemptCount}/${targets.length} endpoints at ${normalizedCityLimit} location(s) each; untested endpoints will be excluded from this generation`;
    }

    const createIntervalMs = Math.max(0, Number(minCreateIntervalMs) || 0);
    let lastMeasurementStartedAt = 0;
    let consecutiveProviderFailures = 0;
    let providerFailureSeen = false;
    for (let index = 0; index < attemptCount; index += 1) {
        const endpoint = targets[index];
        try {
            const waitMs = Math.max(0, createIntervalMs - (Date.now() - lastMeasurementStartedAt));
            if (waitMs > 0) await sleep(waitMs);
            lastMeasurementStartedAt = Date.now();

            const result = await runMeasurement(
                apiBase,
                token,
                endpoint,
                selectedCities,
                timeoutMs,
                pollMs,
                mtrTimeoutSeconds,
                { transport: endpoint.transport, requiredDistinctCities, strictResultStatus: true },
            );
            const row = {
                ...result,
                globalpingVerdict: result.verdict,
                endpointKey: endpoint.key,
                transport: endpoint.transport,
            };

            if (hybridCheckHostVotes) {
                const hybrid = classifyRussiaHybridVotes(endpoint.checkHost, result.cities);
                row.hybridVote = hybrid;
                row.checkHostVote = hybrid.checkHostVote;
                row.verdict = hybrid.verdict;
                row.serviceFailure = Boolean(result.serviceFailure);
                row.error = hybrid.verdict === "UNKNOWN-HYBRID"
                    ? `Hybrid Russia Gate has ${hybrid.positiveVotes}/3 positive votes and ${hybrid.unknownVotes} unknown vote(s)`
                    : "";
            }

            endpointResults[endpoint.key] = row;
            diagnostic.endpoints.push({ key: endpoint.key, ...row });
            diagnostic.attemptedEndpoints += 1;
            if (row.verdict === "PASS-GLOBALPING" || row.verdict === "PASS-HYBRID") {
                diagnostic.passedEndpoints += 1;
            } else if (row.verdict === "FAIL-GLOBALPING" || row.verdict === "FAIL-HYBRID") {
                diagnostic.failedEndpoints += 1;
            } else {
                diagnostic.unknownEndpoints += 1;
            }
            if (row.serviceFailure) {
                diagnostic.providerUnknownEndpoints += 1;
                providerFailureSeen = true;
                consecutiveProviderFailures += 1;
            } else {
                consecutiveProviderFailures = 0;
            }

            console.log(
                `RUSSIA GLOBALPING FALLBACK ${index + 1}/${attemptCount}: ${endpoint.key} => ${row.verdict} ` +
                `(${row.validReachedCities || 0}/${normalizedCityLimit} Globalping; ` +
                `${hybridCheckHostVotes ? `${row.hybridVote?.positiveVotes || 0}/3 total` : `quorum ${requiredDistinctCities}`})`
            );

            // A single inconclusive endpoint is not proof that Globalping is
            // globally down. Continue checking other endpoints; stop only
            // after repeated consecutive provider-side failures to avoid
            // wasting the remaining API budget during an outage.
            if (consecutiveProviderFailures >= 3) {
                setUnknownForRemaining("Globalping returned incomplete results for three consecutive endpoints", index + 1);
                break;
            }
        } catch (error) {
            if (isGlobalpingTargetPolicyRejection(error)) {
                const row = {
                    verdict: "SKIPPED-POLICY",
                    globalpingVerdict: "SKIPPED-POLICY",
                    policySkipped: true,
                    targetRejected: true,
                    targetRejectionType: "blacklisted-address-or-domain",
                    serviceFailure: false,
                    error: "Globalping policy rejected this destination: target is a blacklisted address or domain",
                    validReachedCities: 0,
                    validCompletedCities: 0,
                    cities: [],
                    requiredDistinctCities,
                    endpointKey: endpoint.key,
                    transport: endpoint.transport,
                };
                endpointResults[endpoint.key] = row;
                diagnostic.endpoints.push({ key: endpoint.key, ...row });
                diagnostic.attemptedEndpoints += 1;
                diagnostic.policyRejectedEndpoints += 1;
                console.warn(
                    `RUSSIA GLOBALPING FALLBACK ${index + 1}/${attemptCount}: ${endpoint.key} => SKIPPED-POLICY ` +
                    "(Globalping does not permit this target; excluded from this generation)"
                );
                // This is a target-specific policy decision, not a provider outage.
                // Continue with the remaining endpoints and never record it as a
                // reachability failure or quarantine signal.
                consecutiveProviderFailures = 0;
                continue;
            }

            const row = {
                verdict: "UNKNOWN-GLOBALPING",
                globalpingVerdict: "UNKNOWN-GLOBALPING",
                serviceFailure: true,
                error: error?.message || String(error),
                validReachedCities: 0,
                validCompletedCities: 0,
                cities: [],
                requiredDistinctCities,
                endpointKey: endpoint.key,
                transport: endpoint.transport,
            };
            if (hybridCheckHostVotes) {
                const hybrid = classifyRussiaHybridVotes(endpoint.checkHost, []);
                row.hybridVote = hybrid;
                row.checkHostVote = hybrid.checkHostVote;
                row.verdict = hybrid.verdict;
            }
            endpointResults[endpoint.key] = row;
            diagnostic.endpoints.push({ key: endpoint.key, ...row });
            diagnostic.attemptedEndpoints += 1;
            diagnostic.unknownEndpoints += 1;
            diagnostic.providerUnknownEndpoints += 1;
            providerFailureSeen = true;
            consecutiveProviderFailures += 1;
            console.warn(`RUSSIA GLOBALPING FALLBACK ${index + 1}/${attemptCount}: ${endpoint.key} => UNKNOWN (${row.error})`);

            const status = Number(error?.status || 0);
            if (status === 401 || status === 403 || status === 429 || consecutiveProviderFailures >= 3) {
                setUnknownForRemaining(
                    status === 429
                        ? "Globalping API rate limit was reached during fallback"
                        : status === 401 || status === 403
                            ? `Globalping API authorization failed (HTTP ${status})`
                            : "Globalping failed for three consecutive endpoints",
                    index + 1,
                );
                break;
            }
        }
    }

    if (diagnostic.budgetLimited) {
        setBudgetSkippedForRemaining(
            `Not tested: Globalping hourly quota reserved; capacity was ${attemptCount}/${targets.length} endpoints`,
            attemptCount,
        );
    }
    const policyRejectedEndpoints = Object.values(endpointResults)
        .filter(row => row.policySkipped === true).length;
    diagnostic.policyRejectedEndpoints = policyRejectedEndpoints;
    diagnostic.policyExclusionLimitExceeded =
        policyRejectedEndpoints > diagnostic.maxPolicyRejectedEndpoints;

    if (diagnostic.policyExclusionLimitExceeded) {
        const reason =
            `Globalping rejected ${policyRejectedEndpoints}/${targets.length} targets by policy, ` +
            `exceeding the safe exclusion limit of ${diagnostic.maxPolicyRejectedEndpoints}; publication is blocked`;
        for (const endpoint of targets) {
            const row = endpointResults[endpoint.key];
            if (row?.policySkipped !== true) continue;
            const blockedRow = {
                ...row,
                verdict: "UNKNOWN-GLOBALPING",
                globalpingVerdict: "SKIPPED-POLICY",
                policySkipped: false,
                policyRejected: true,
                serviceFailure: true,
                error: reason,
            };
            endpointResults[endpoint.key] = blockedRow;
            const diagnosticIndex = diagnostic.endpoints.findIndex(item => item.key === endpoint.key);
            if (diagnosticIndex >= 0) diagnostic.endpoints[diagnosticIndex] = { key: endpoint.key, ...blockedRow };
        }
        diagnostic.skippedReason = reason;
    }

    diagnostic.unknownEndpoints = Object.values(endpointResults)
        .filter(row => row.verdict === "UNKNOWN-GLOBALPING" || row.verdict === "UNKNOWN-HYBRID").length;
    diagnostic.skippedEndpoints = Object.values(endpointResults)
        .filter(row => row.budgetSkipped === true || row.policySkipped === true).length;
    diagnostic.providerUnknownEndpoints = Object.values(endpointResults)
        .filter(row => row.serviceFailure === true).length;
    diagnostic.serviceAvailable = !providerFailureSeen && diagnostic.providerUnknownEndpoints === 0;
    if (diagnostic.unknownEndpoints > 0 && !diagnostic.skippedReason) {
        diagnostic.skippedReason = "Globalping returned incomplete evidence for one or more endpoints";
    } else if (diagnostic.policyRejectedEndpoints > 0 && !diagnostic.skippedReason) {
        diagnostic.skippedReason =
            `${diagnostic.policyRejectedEndpoints} target(s) were excluded because Globalping blacklisted them`;
    }
    return { endpointResults, diagnostic };
}

export async function runLteGlobalpingGate({
    healthResults = [],
    enabled = true,
    apiBase = "https://api.globalping.io/v1",
    token = "",
    cityLimit = 3,
    minDistinctCities = 2,
    requireEyeball = true,
    reserveTests = 10,
    timeoutMs = 30000,
    pollMs = 700,
    mtrTimeoutSeconds = 12,
} = {}) {
    const normalizedCityLimit = Math.max(3, Math.min(6, Number(cityLimit) || 3));
    const requiredCities = Math.max(2, Math.min(normalizedCityLimit, Number(minDistinctCities) || 2));
    const beforeGlobalpingLinks = [...new Set(healthResults.filter(r => r?.whiteList && r?.ok).map(r => String(r.link || "").trim()).filter(Boolean))];
    const tcpResults = healthResults.filter(isEligibleLteTcp);
    const endpointGroups = new Map();
    for (const result of tcpResults) {
        try {
            const key = endpointKey(result.link);
            const group = endpointGroups.get(key) || { key, link: result.link, members: [] };
            group.members.push(result);
            endpointGroups.set(key, group);
        } catch {}
    }

    const empty = {
        generatedAt: new Date().toISOString(),
        provider: "globalping",
        purpose: "LTE-only post-Xray Russian transport gate",
        enabled: Boolean(enabled),
        selectedCities: [],
        cityCount: 0,
        requiredDistinctCities: requiredCities,
        beforeGlobalpingLinks,
        attemptedEndpoints: 0,
        passed2of3Endpoints: 0,
        passed3of3Endpoints: 0,
        failedEndpoints: 0,
        failOpen: true,
        serviceAvailable: false,
        skippedReason: "",
        endpoints: [],
    };

    if (!enabled || !tcpResults.length) {
        empty.skippedReason = !enabled ? "disabled" : "no-xray-passing-lte-tcp-links";
        return {
            attemptedEndpoints: 0,
            passed2of3Endpoints: 0,
            passed3of3Endpoints: 0,
            failOpen: true,
            serviceAvailable: false,
            cityCount: 0,
            excludedLinkFingerprints: new Set(),
            endpointByLinkFingerprint: {},
            beforeGlobalpingLinks,
            globalping2of3Links: beforeGlobalpingLinks,
            globalping3of3Links: [],
            finalPublishedLinks: beforeGlobalpingLinks,
            diagnostic: empty,
        };
    }

    let probes = [];
    let limits;
    let probeDiscoveryError = "";
    try {
        limits = await getLimits(apiBase, token, timeoutMs);
    } catch (error) {
        return {
            attemptedEndpoints: 0,
            passed2of3Endpoints: 0,
            passed3of3Endpoints: 0,
            failOpen: true,
            serviceAvailable: false,
            cityCount: 0,
            excludedLinkFingerprints: new Set(),
            endpointByLinkFingerprint: {},
            beforeGlobalpingLinks,
            globalping2of3Links: beforeGlobalpingLinks,
            globalping3of3Links: [],
            finalPublishedLinks: beforeGlobalpingLinks,
            diagnostic: { ...empty, skippedReason: `Globalping limits failed: ${error?.message || String(error)}` },
        };
    }
    try {
        probes = await getProbes(apiBase, token, timeoutMs);
    } catch (error) {
        probeDiscoveryError = error?.message || String(error);
    }

    const cityRows = chooseLteGateCities(probes, normalizedCityLimit, Boolean(requireEyeball));
    const selectionMode = cityRows.some(city => city.selectionSource === "fallback-candidate")
        ? "fallback-candidate-locations-no-complete-live-inventory"
        : cityRows.every(city => city.requireEyeball)
            ? "best-live-eyeball-inventory"
            : "best-live-eyeball-plus-other-live-russian-locations";
    if (cityRows.length < normalizedCityLimit) {
        return {
            attemptedEndpoints: 0,
            passed2of3Endpoints: 0,
            passed3of3Endpoints: 0,
            failOpen: true,
            serviceAvailable: false,
            cityCount: cityRows.length,
            excludedLinkFingerprints: new Set(),
            endpointByLinkFingerprint: {},
            beforeGlobalpingLinks,
            globalping2of3Links: beforeGlobalpingLinks,
            globalping3of3Links: [],
            finalPublishedLinks: beforeGlobalpingLinks,
            diagnostic: { ...empty, selectedCities: cityRows, cityCount: cityRows.length, limits, selectionMode, probeDiscoveryError: probeDiscoveryError || undefined, skippedReason: `need-${normalizedCityLimit}-Russian locations, found-${cityRows.length}` },
        };
    }

    // The gate accepts 2/3, while 3/3 is retained as a stronger diagnostic tier.
    const perEndpointTests = normalizedCityLimit;
    const remaining = Number(limits?.remaining);
    const availableEndpoints = Number.isFinite(remaining)
        ? Math.floor(Math.max(0, remaining - Math.max(0, Number(reserveTests) || 0)) / perEndpointTests)
        : 0;
    if (!Number.isFinite(remaining) || availableEndpoints < 1) {
        return {
            attemptedEndpoints: 0,
            passed2of3Endpoints: 0,
            passed3of3Endpoints: 0,
            failOpen: true,
            serviceAvailable: false,
            cityCount: cityRows.length,
            excludedLinkFingerprints: new Set(),
            endpointByLinkFingerprint: {},
            beforeGlobalpingLinks,
            globalping2of3Links: beforeGlobalpingLinks,
            globalping3of3Links: [],
            finalPublishedLinks: beforeGlobalpingLinks,
            diagnostic: { ...empty, selectedCities: cityRows, cityCount: cityRows.length, limits, selectionMode, probeDiscoveryError: probeDiscoveryError || undefined, skippedReason: "Globalping budget unavailable or exhausted" },
        };
    }

    const targets = [...endpointGroups.values()]
        .sort((a, b) => a.key.localeCompare(b.key))
        .slice(0, availableEndpoints);

    const endpoints = [];
    const excludedLinkFingerprints = new Set();
    const endpointByLinkFingerprint = {};
    let serviceFailure = false;

    for (let index = 0; index < targets.length; index += 1) {
        const endpoint = targets[index];
        try {
            const result = await runMeasurement(apiBase, token, endpoint, cityRows, timeoutMs, pollMs, mtrTimeoutSeconds);
            endpoint.globalping = result;
            endpoints.push({ key: endpoint.key, ...result });
            for (const member of endpoint.members) endpointByLinkFingerprint[member.linkFingerprint] = { ...result, endpointKey: endpoint.key };
            if (result.verdict === "FAIL-GLOBALPING") {
                for (const member of endpoint.members) excludedLinkFingerprints.add(String(member.linkFingerprint || ""));
            }
            if (result.serviceFailure || result.verdict === "UNKNOWN-GLOBALPING") serviceFailure = true;
            console.log(`LTE GLOBALPING ${index + 1}/${targets.length}: ${endpoint.key} => ${result.verdict} (${result.validReachedCities || 0}/${normalizedCityLimit})`);
        } catch (error) {
            serviceFailure = true;
            const result = { verdict: "UNKNOWN-GLOBALPING", serviceFailure: true, error: error?.message || String(error), cities: [], validReachedCities: 0 };
            endpoints.push({ key: endpoint.key, ...result });
            for (const member of endpoint.members) endpointByLinkFingerprint[member.linkFingerprint] = { ...result, endpointKey: endpoint.key };
            console.warn(`LTE GLOBALPING ${index + 1}/${targets.length}: ${endpoint.key} => UNKNOWN (${result.error})`);
        }
    }

    // An unavailable service must never create an empty subscription. Real
    // measurement FAILs still filter that endpoint; UNKNOWN remains fail-open.
    const finalPublishedLinks = beforeGlobalpingLinks.filter(link => {
        try {
            const key = endpointKey(link);
            const endpoint = endpointGroups.get(key);
            if (!endpoint) return true;
            const result = endpoint.globalping;
            if (!result || result.verdict === "UNKNOWN-GLOBALPING") return true;
            if (result.verdict === "FAIL-GLOBALPING") return false;
            return result.validReachedCities >= requiredCities;
        } catch {
            return true;
        }
    });

    const globalping2of3Links = beforeGlobalpingLinks.filter(link => {
        try {
            const endpoint = endpointGroups.get(endpointKey(link));
            return Boolean(endpoint?.globalping) && Number(endpoint.globalping.validReachedCities) >= requiredCities;
        } catch {
            return false;
        }
    });

    const globalping3of3Links = beforeGlobalpingLinks.filter(link => {
        try {
            const endpoint = endpointGroups.get(endpointKey(link));
            return Boolean(endpoint?.globalping) && Number(endpoint.globalping.validReachedCities) >= normalizedCityLimit;
        } catch {
            return false;
        }
    });

    const passed2of3Endpoints = endpoints.filter(row => Number(row.validReachedCities) >= requiredCities).length;
    const passed3of3Endpoints = endpoints.filter(row => Number(row.validReachedCities) >= normalizedCityLimit).length;
    const failedEndpoints = endpoints.filter(row => row.verdict === "FAIL-GLOBALPING").length;

    return {
        attemptedEndpoints: endpoints.length,
        passed2of3Endpoints,
        passed3of3Endpoints,
        failOpen: serviceFailure || endpoints.length === 0,
        serviceAvailable: !serviceFailure,
        cityCount: normalizedCityLimit,
        excludedLinkFingerprints,
        endpointByLinkFingerprint,
        beforeGlobalpingLinks,
        globalping2of3Links,
        globalping3of3Links,
        finalPublishedLinks,
        diagnostic: {
            ...empty,
            enabled: true,
            selectedCities: cityRows,
            selectionMode,
            probeDiscoveryError: probeDiscoveryError || undefined,
            cityCount: normalizedCityLimit,
            requiredDistinctCities: requiredCities,
            limits,
            attemptedEndpoints: endpoints.length,
            passed2of3Endpoints,
            passed3of3Endpoints,
            failedEndpoints,
            failOpen: serviceFailure || endpoints.length === 0,
            serviceAvailable: !serviceFailure,
            endpoints,
        },
    };
}
