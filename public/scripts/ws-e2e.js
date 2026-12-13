/*
 * End-to-end encryption for the WebSocket fallback (WSPeer).
 *
 * When two peers cannot open a direct WebRTC connection, PairDrop relays
 * every message through the signaling server. Without this layer the server
 * sees file contents, file names, thumbnails and texts in plain text.
 *
 * Protocol (v1):
 *   1. Each WSPeer generates an ephemeral ECDH P-256 key pair.
 *   2. The public keys travel inside the existing 'signal' messages.
 *   3. Both sides compute the ECDH shared secret and run HKDF-SHA-256 with
 *      salt = SHA-256(sorted public keys) to derive:
 *        - one AES-256-GCM key per direction (bound to the sender's public key)
 *        - 64 bits used as the 16-digit connection hash shown in the UI
 *   4. Every payload (JSON string or binary chunk) is framed as
 *      [1 byte kind][payload] and sealed with AES-GCM. The 96-bit IV is a
 *      per-direction message counter, so it is never sent: a message that is
 *      dropped, replayed, reordered or modified by the relay fails to decrypt.
 *
 * The server only relays opaque ciphertext. It could still try to swap the
 * public keys (man in the middle); comparing the connection hash shown on
 * both devices detects that.
 */
class WsE2E {

    static PROTOCOL = 'pairdrop-ws-e2e-v1';
    static KIND_TEXT = 0;
    static KIND_BINARY = 1;

    static isSupported() {
        return !!(globalThis.crypto && globalThis.crypto.subtle);
    }

    constructor() {
        this._subtle = globalThis.crypto.subtle;
        this._keyPairPromise = this._subtle.generateKey(
            {name: 'ECDH', namedCurve: 'P-256'},
            false,
            ['deriveBits']
        );
        this._ownPublicKeyPromise = this._keyPairPromise
            .then(keyPair => this._subtle.exportKey('raw', keyPair.publicKey))
            .then(raw => new Uint8Array(raw));

        this._keysPromise = null;
        this._peerPublicKeyB64 = null;
        this._txChain = Promise.resolve();
        this._rxChain = Promise.resolve();
        this.connectionHash = '';
    }

    async getPublicKey() {
        return WsE2E._toBase64(await this._ownPublicKeyPromise);
    }

    hasKeys() {
        return !!this._keysPromise;
    }

    // Must be called synchronously when the peer's key arrives so that
    // messages received right after it wait for the derivation.
    setPeerPublicKey(peerPublicKeyB64) {
        if (this._keysPromise && this._peerPublicKeyB64 === peerPublicKeyB64) {
            return this._keysPromise;
        }
        this._peerPublicKeyB64 = peerPublicKeyB64;
        this._keysPromise = this._deriveKeys(peerPublicKeyB64);
        return this._keysPromise;
    }

    async _deriveKeys(peerPublicKeyB64) {
        const keyPair = await this._keyPairPromise;
        const ownRaw = await this._ownPublicKeyPromise;
        const peerRaw = new Uint8Array(WsE2E._fromBase64(peerPublicKeyB64));

        const peerKey = await this._subtle.importKey(
            'raw', peerRaw, {name: 'ECDH', namedCurve: 'P-256'}, false, []
        );
        const shared = await this._subtle.deriveBits(
            {name: 'ECDH', public: peerKey}, keyPair.privateKey, 256
        );

        // Same salt on both sides: public keys in a fixed (sorted) order
        const [first, second] = WsE2E._compareBytes(ownRaw, peerRaw) <= 0
            ? [ownRaw, peerRaw]
            : [peerRaw, ownRaw];
        const salt = await this._subtle.digest('SHA-256', WsE2E._concat(first, second));

        const hkdfKey = await this._subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey', 'deriveBits']);
        const info = (label, publicKey) => WsE2E._concat(
            new TextEncoder().encode(`${WsE2E.PROTOCOL} ${label} `),
            publicKey || new Uint8Array(0)
        );
        const aesKey = (publicKey) => this._subtle.deriveKey(
            {name: 'HKDF', hash: 'SHA-256', salt: salt, info: info('message-key', publicKey)},
            hkdfKey,
            {name: 'AES-GCM', length: 256},
            false,
            ['encrypt', 'decrypt']
        );

        const sendKey = await aesKey(ownRaw);
        const receiveKey = await aesKey(peerRaw);

        const hashBits = await this._subtle.deriveBits(
            {name: 'HKDF', hash: 'SHA-256', salt: salt, info: info('connection-hash')},
            hkdfKey,
            64
        );
        let hash = new DataView(hashBits).getBigUint64(0) % 10000000000000000n;
        this.connectionHash = hash.toString().padStart(16, '0');

        return {sendKey: sendKey, receiveKey: receiveKey, sendCounter: 0, receiveCounter: 0};
    }

    // Encrypts and hands the result to `deliver` strictly in call order.
    encryptAndSend(payload, deliver) {
        const run = async () => {
            if (!this._keysPromise) throw new Error('E2E: peer public key not received yet');
            const keys = await this._keysPromise;
            const plain = WsE2E._frame(payload);
            const iv = WsE2E._counterIv(keys.sendCounter++);
            const sealed = await this._subtle.encrypt({name: 'AES-GCM', iv: iv}, keys.sendKey, plain);
            deliver(WsE2E._toBase64(sealed));
        };
        this._txChain = this._txChain.then(run, run);
        return this._txChain;
    }

    // Decrypts and hands the payload to `onPayload` strictly in arrival order.
    decryptAndReceive(dataB64, onPayload) {
        const run = async () => {
            if (!this._keysPromise) throw new Error('E2E: encrypted message before key exchange');
            const keys = await this._keysPromise;
            const iv = WsE2E._counterIv(keys.receiveCounter);
            const plain = await this._subtle.decrypt(
                {name: 'AES-GCM', iv: iv}, keys.receiveKey, WsE2E._fromBase64(dataB64)
            );
            keys.receiveCounter++;
            onPayload(WsE2E._unframe(plain));
        };
        this._rxChain = this._rxChain.then(run, run);
        return this._rxChain;
    }

    static _frame(payload) {
        let kind, body;
        if (typeof payload === 'string') {
            kind = WsE2E.KIND_TEXT;
            body = new TextEncoder().encode(payload);
        }
        else {
            kind = WsE2E.KIND_BINARY;
            body = new Uint8Array(payload);
        }
        const framed = new Uint8Array(body.byteLength + 1);
        framed[0] = kind;
        framed.set(body, 1);
        return framed;
    }

    static _unframe(buffer) {
        const bytes = new Uint8Array(buffer);
        const body = bytes.slice(1);
        if (bytes[0] === WsE2E.KIND_TEXT) return new TextDecoder().decode(body);
        if (bytes[0] === WsE2E.KIND_BINARY) return body.buffer;
        throw new Error('E2E: unknown payload kind');
    }

    static _counterIv(counter) {
        if (!Number.isSafeInteger(counter)) throw new Error('E2E: message counter exhausted');
        const iv = new Uint8Array(12);
        new DataView(iv.buffer).setBigUint64(4, BigInt(counter));
        return iv;
    }

    static _concat(a, b) {
        const out = new Uint8Array(a.byteLength + b.byteLength);
        out.set(a, 0);
        out.set(b, a.byteLength);
        return out;
    }

    static _compareBytes(a, b) {
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i++) {
            if (a[i] !== b[i]) return a[i] - b[i];
        }
        return a.length - b.length;
    }

    static _toBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const step = 0x8000;
        for (let i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
        }
        return btoa(binary);
    }

    static _fromBase64(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }
}
