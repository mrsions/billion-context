import { createHash } from "node:crypto";
import type http from "node:http";
import { DecompressedTooLargeError } from "../content-encoding.js";
import { limitsDecodedBytes } from "../knobs.js";
import type { DecodedRequestAdmission } from "../request-body-budget.js";

// A transport checkpoint, not a session snapshot: cache bytes before any
// normalization, folding or tool injection. The host ends the prefix BEFORE
// the per-request clock and sends the current suffix, including generation
// options, verbatim. Never serve these private bytes through a read endpoint.
export const RESPONSES_DELTA_PATH = "/__bili/plugin/responses-delta";
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 64;
const hex = /^[a-f0-9]{64}$/;

interface Prefix {
    route: string;
    bytes: Buffer;
    digest: string;
}

export class ResponsesDelta {
    private readonly entries = new Map<string, Prefix>();
    private size = 0;

    private forget(key: string): void {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        this.size -= entry.bytes.length;
    }

    // Called only behind the management gate. The host supplies a private
    // random namespace bound to its session + target, never a provider key.
    open(req: http.IncomingMessage, res: http.ServerResponse) {
        const key = req.headers["x-bili-delta-key"];
        if (typeof key !== "string" || !hex.test(key)) {
            res.writeHead(400).end();
            return;
        }
        if (req.method === "GET" && req.url === RESPONSES_DELTA_PATH) {
            const prefix = this.entries.get(key);
            res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify({ version: 1, bytes: prefix?.bytes.length ?? 0, digest: prefix?.digest ?? "" }));
            return;
        }

        const target = req.url?.slice(RESPONSES_DELTA_PATH.length);
        const conversation = req.headers["x-bili-plugin-conversation"];
        const base = req.headers["x-bili-delta-base"];
        const keep = Number(req.headers["x-bili-delta-keep"]);
        if (req.method !== "POST" || !target || !/^\/bili\/(?:responses\/)?https?:\/\/[^?]+\/responses(?:\?|$)/.test(target)
            || req.headers["x-bili-plugin"] !== "opencode" || typeof conversation !== "string" || !conversation
            || !Number.isSafeInteger(keep) || keep <= 0 || keep > MAX_BYTES
            || (base !== undefined && (typeof base !== "string" || !hex.test(base)))) {
            res.writeHead(400).end();
            return;
        }
        const route = createHash("sha256").update(conversation).update("\0").update(target).digest("hex");
        req.url = target;
        delete req.headers["x-bili-delta-key"];
        delete req.headers["x-bili-delta-base"];
        delete req.headers["x-bili-delta-keep"];

        return (body: Buffer, admission: DecodedRequestAdmission): Buffer | undefined => {
            if (base !== undefined) {
                const prefix = this.entries.get(key);
                if (!prefix || prefix.route !== route || prefix.digest !== base) {
                    // Only this local, pre-dispatch refusal may trigger a resend.
                    res.writeHead(409, { "x-bili-delta-miss": key }).end();
                    return;
                }
                const size = prefix.bytes.length + body.length;
                const limit = limitsDecodedBytes();
                if (size > limit) throw new DecompressedTooLargeError(limit);
                admission.observe(size);
                body = Buffer.concat([prefix.bytes, body], size);
            }
            if (keep > body.length) {
                res.writeHead(400).end();
                return;
            }

            this.forget(key);
            while (this.entries.size >= MAX_ENTRIES || this.size + keep > MAX_BYTES) {
                const oldest = this.entries.keys().next().value;
                if (oldest === undefined) break;
                this.forget(oldest);
            }
            // Own only the retained bytes, not a view pinning the entire body.
            const bytes = Buffer.from(body.subarray(0, keep));
            const digest = createHash("sha256").update(bytes).digest("hex");
            this.entries.set(key, { route, bytes, digest });
            this.size += keep;
            return body;
        };
    }
}
