/** UUID v4 for HTTPS and trusted LAN HTTP. getRandomValues remains available
 * where randomUUID requires a secure context. Never fall back to Math.random. */
export function createRequestId(): string {
    const source = globalThis.crypto;
    if (typeof source?.randomUUID === "function") return source.randomUUID();
    if (typeof source?.getRandomValues !== "function") {
        throw new Error("This browser cannot create a secure request ID. Use an updated browser or HTTPS.");
    }
    const bytes = source.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
