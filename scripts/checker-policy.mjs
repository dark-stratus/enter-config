// Central Russia reachability policy shared by preflight, gate and pool ranking.
export const CHECKER_POLICY = Object.freeze({
    algorithmVersion: 45,
    primaryNode: "ru1.node.check-host.net",
    // These are the only Check-Host Russia nodes supported by the policy.
    // The runtime uses /nodes/hosts to determine which of them are published
    // right now; nodes are not assumed to be online merely because they exist here.
    candidateNodes: Object.freeze([
        "ru1.node.check-host.net",
        "ru2.node.check-host.net",
        "ru3.node.check-host.net",
        "ru4.node.check-host.net",
        "ru5.node.check-host.net",
    ]),
    // Safe compatibility fallback if Check-Host's node inventory endpoint is
    // temporarily unavailable. New ru4/ru5 nodes are used only when discovered.
    defaultNodes: Object.freeze([
        "ru1.node.check-host.net",
        "ru2.node.check-host.net",
        "ru3.node.check-host.net",
    ]),
    minimumAvailableNodes: 1,
    defaultQuorum: 2,
    expandedQuorum: 3,
});

export function getCheckHostQuorum(nodeCount) {
    const count = Math.max(0, Math.floor(Number(nodeCount) || 0));
    if (count >= 4) return CHECKER_POLICY.expandedQuorum;
    if (count >= 2) return CHECKER_POLICY.defaultQuorum;
    if (count === 1) return 1;
    return 0;
}

/**
 * Returns published Russian checker IDs from Check-Host /nodes/hosts.
 * null means malformed inventory; [] is a valid response with no known
 * supported Russian checker currently published.
 */
export function selectPublishedCheckHostNodes(payload) {
    const inventory = payload?.nodes;
    if (!inventory || typeof inventory !== "object" || Array.isArray(inventory)) return null;
    const published = new Set(Object.keys(inventory).map(value => String(value).trim().toLowerCase()));
    return CHECKER_POLICY.candidateNodes.filter(node => {
        if (!published.has(node)) return false;
        const location = inventory[node]?.location;
        return !Array.isArray(location) || !location[0] || String(location[0]).toLowerCase() === "ru";
    });
}

export function isCheckHostPositive(result, transport = "tcp") {
    if (!result || typeof result !== "object") return false;
    if (result.reachable === true) return true;
    return transport === "udp" && result.udpUsable === true;
}

export function getPrimaryCheckerEvidence(results, transport = "tcp") {
    const rows = Array.isArray(results) ? results.filter(row => row && typeof row === "object") : [];
    // Keep the legacy field name for report compatibility, but choose evidence
    // from the currently selected live checker set rather than requiring ru1.
    const row = rows.find(result => isCheckHostPositive(result, transport)) ||
        rows.find(result => !result.inconclusive) || rows[0] || null;
    const positive = isCheckHostPositive(row, transport);

    return {
        node: row?.node || null,
        positive,
        status: positive
            ? "positive"
            : row?.inconclusive
                ? "inconclusive"
                : row
                    ? "negative"
                    : "not-tested",
        reachable: Boolean(row?.reachable),
        udpUsable: Boolean(row?.udpUsable),
        inconclusive: Boolean(row?.inconclusive),
        latencyMs: Number(row?.latencyMs) || 0,
    };
}
