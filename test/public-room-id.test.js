import {test} from "node:test";
import assert from "node:assert";
import http from "node:http";
import {once} from "node:events";
import {WebSocket} from "ws";

import PairDropWsServer from "../server/ws-server.js";

test("join-public-room rejects __proto__ as a room id", async t => {
    const server = http.createServer().listen(0);
    await once(server, "listening");
    new PairDropWsServer(server, {rtcConfig: {}, wsFallback: false, rateLimit: false, ipv6Localize: false, debugMode: false});

    const client = new WebSocket(`ws://localhost:${server.address().port}/?webrtc_supported=true`, {headers: {"user-agent": "test"}});
    t.after(() => { client.close(); server.close(); setImmediate(() => process.exit()); });

    const reply = new Promise(resolve => client.on("message", data => {
        const msg = JSON.parse(data);
        if (msg.type === "public-room-id-invalid" || msg.roomType === "public-id") resolve(msg.type);
    }));
    await once(client, "open");
    client.send(JSON.stringify({type: "join-public-room", publicRoomId: "__proto__", createIfInvalid: true}));

    assert.strictEqual(await reply, "public-room-id-invalid");
    assert.deepStrictEqual(Object.keys(Object.prototype), []);
});
