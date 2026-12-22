import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WSClient } from "@larksuiteoapi/node-sdk";
import {
  buildCardActionReply,
  decodeCardAction,
  decodeMessage,
  enableCardFrames,
  sanitizeAtTags,
  splitMessageChunks,
  type WsFrame,
} from "../src/feishu/wire.js";

const APP_ID = "cli_testapp123456";
const BOT_OPEN_ID = "ou_bot000000000001";
const OWNER_OPEN_ID = "ou_user00000000001";
const OTHER_OPEN_ID = "ou_other0000000001";
const CHAT_ID = "oc_chat00000000001";

function baseEvent(messageOverrides: Record<string, unknown>, envelopeOverrides: Record<string, unknown> = {}) {
  return {
    app_id: APP_ID,
    event_id: "evt_001",
    sender: { sender_type: "user", sender_id: { open_id: OWNER_OPEN_ID } },
    message: {
      message_id: "om_msg00000000001",
      chat_id: CHAT_ID,
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "hello" }),
      ...messageOverrides,
    },
    ...envelopeOverrides,
  };
}

describe("feishu wire decoder", () => {
  it("decodes 1v1 p2p text and thread messages", () => {
    const top = decodeMessage(baseEvent({ chat_type: "p2p" }), APP_ID, BOT_OPEN_ID);
    assert.ok(top);
    assert.equal(top.message.group, false);
    assert.equal(top.message.rootId, "om_msg00000000001");

    const reply = decodeMessage(
      baseEvent({ chat_type: "p2p", root_id: "om_card0000000001", thread_id: "omt_p2p0001" }),
      APP_ID,
      BOT_OPEN_ID,
    );
    assert.ok(reply);
    assert.equal(reply.message.group, false);
    assert.equal(reply.message.rootId, "om_card0000000001");
    assert.equal(reply.message.threadId, "omt_p2p0001");
  });

  it("decodes plain group text without mention", () => {
    const decoded = decodeMessage(baseEvent({ root_id: "om_root0000000001", thread_id: "omt_thread0001" }), APP_ID, BOT_OPEN_ID);
    assert.ok(decoded);
    assert.equal(decoded.message.text, "hello");
    assert.equal(decoded.message.rootId, "om_root0000000001");
    assert.equal(decoded.message.threadId, "omt_thread0001");
    assert.equal(decoded.message.mentionedBot, false);
    assert.equal(decoded.message.mentionedOther, false);
  });

  it("strips @bot mention and marks mentionedBot=true", () => {
    const decoded = decodeMessage(
      baseEvent({
        content: JSON.stringify({ text: "@_user_1   /on" }),
        mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "AGY Relay" }],
      }),
      APP_ID,
      BOT_OPEN_ID,
    );
    assert.ok(decoded);
    assert.equal(decoded.message.text, "/on");
    assert.equal(decoded.message.mentionedBot, true);
    assert.equal(decoded.message.mentionedOther, false);
  });

  it("flags mentionedOther when another user is mentioned", () => {
    const decoded = decodeMessage(
      baseEvent({
        content: JSON.stringify({ text: "@_user_1 check this" }),
        mentions: [{ key: "@_user_1", id: { open_id: OTHER_OPEN_ID }, name: "Alice" }],
      }),
      APP_ID,
      BOT_OPEN_ID,
    );
    assert.ok(decoded);
    assert.equal(decoded.message.text, "@Alice check this");
    assert.equal(decoded.message.mentionedBot, false);
    assert.equal(decoded.message.mentionedOther, true);
  });

  it("decodes image-only message", () => {
    const decoded = decodeMessage(
      baseEvent({
        message_type: "image",
        content: JSON.stringify({ image_key: "img_v3_001_abc" }),
      }),
      APP_ID,
      BOT_OPEN_ID,
    );
    assert.ok(decoded);
    assert.equal(decoded.message.text, "");
    assert.deepEqual(decoded.message.imageKeys, ["img_v3_001_abc"]);
  });

  it("decodes post rich text with @bot, code_block, link, and images", () => {
    const decoded = decodeMessage(
      baseEvent({
        message_type: "post",
        content: JSON.stringify({
          zh_cn: {
            title: "Bug Report",
            content: [
              [
                { tag: "at", user_id: BOT_OPEN_ID, user_name: "Bot" },
                { tag: "text", text: " Please inspect " },
                { tag: "a", text: "docs", href: "https://example.com/docs" },
              ],
              [{ tag: "img", image_key: "img_post_01" }],
              [{ tag: "code_block", language: "ts", text: "const x = 1;" }],
            ],
          },
        }),
      }),
      APP_ID,
      BOT_OPEN_ID,
    );
    assert.ok(decoded);
    assert.equal(decoded.message.mentionedBot, true);
    assert.equal(decoded.message.mentionedOther, false);
    assert.deepEqual(decoded.message.imageKeys, ["img_post_01"]);
    assert.match(decoded.message.text, /Bug Report/);
    assert.match(decoded.message.text, /Please inspect docs \(https:\/\/example\.com\/docs\)/);
    assert.match(decoded.message.text, /```ts\nconst x = 1;\n```/);
  });

  it("rejects mismatched app_id or non-user sender", () => {
    assert.equal(decodeMessage(baseEvent({}, { app_id: "cli_other" }), APP_ID, BOT_OPEN_ID), undefined);
    assert.equal(
      decodeMessage(baseEvent({}, { sender: { sender_type: "app", sender_id: { open_id: BOT_OPEN_ID } } }), APP_ID, BOT_OPEN_ID),
      undefined,
    );
  });

  it("decodes card.action.trigger for open_conv, refresh_dir, and toggle_relay", () => {
    const open = decodeCardAction(
      {
        app_id: APP_ID,
        event_id: "evt_card1",
        operator: { open_id: OWNER_OPEN_ID },
        context: { open_message_id: "om_dir1", open_chat_id: CHAT_ID },
        action: {
          tag: "button",
          value: { kind: "agy_relay", action: "open_conv", conversationId: "conv-1234" },
        },
      },
      APP_ID,
    );
    assert.deepEqual(open, {
      kind: "open_conv",
      conversationId: "conv-1234",
      eventId: "evt_card1",
      messageId: "om_dir1",
      chatId: CHAT_ID,
      openId: OWNER_OPEN_ID,
    });

    const refresh = decodeCardAction(
      {
        app_id: APP_ID,
        event_id: "evt_card2",
        operator: { open_id: OWNER_OPEN_ID },
        open_message_id: "om_dir1",
        open_chat_id: CHAT_ID,
        action: { tag: "button", value: { kind: "agy_relay", action: "refresh_dir" } },
      },
      APP_ID,
    );
    assert.equal(refresh?.kind, "refresh_dir");

    const toggle = decodeCardAction(
      {
        app_id: APP_ID,
        event_id: "evt_card3",
        operator: { open_id: OWNER_OPEN_ID },
        context: { open_message_id: "om_dir1", open_chat_id: CHAT_ID },
        action: { tag: "button", value: { kind: "agy_relay", action: "toggle_relay" } },
      },
      APP_ID,
    );
    assert.deepEqual(toggle, {
      kind: "toggle_relay",
      eventId: "evt_card3",
      messageId: "om_dir1",
      chatId: CHAT_ID,
      openId: OWNER_OPEN_ID,
    });
    assert.equal("target" in toggle!, false);

    const toggleOn = decodeCardAction(
      {
        app_id: APP_ID,
        event_id: "evt_card3_on",
        operator: { open_id: OWNER_OPEN_ID },
        context: { open_message_id: "om_dir1", open_chat_id: CHAT_ID },
        action: { tag: "button", value: { kind: "agy_relay", action: "toggle_relay", target: "on" } },
      },
      APP_ID,
    );
    assert.deepEqual(toggleOn, {
      kind: "toggle_relay",
      target: "on",
      eventId: "evt_card3_on",
      messageId: "om_dir1",
      chatId: CHAT_ID,
      openId: OWNER_OPEN_ID,
    });

    const toggleOff = decodeCardAction(
      {
        app_id: APP_ID,
        event_id: "evt_card3_off",
        operator: { open_id: OWNER_OPEN_ID },
        context: { open_message_id: "om_dir1", open_chat_id: CHAT_ID },
        action: { tag: "button", value: { kind: "agy_relay", action: "toggle_relay", target: "off" } },
      },
      APP_ID,
    );
    assert.deepEqual(toggleOff, {
      kind: "toggle_relay",
      target: "off",
      eventId: "evt_card3_off",
      messageId: "om_dir1",
      chatId: CHAT_ID,
      openId: OWNER_OPEN_ID,
    });

    const toggleInvalidTarget = decodeCardAction(
      {
        app_id: APP_ID,
        event_id: "evt_card3_bad",
        operator: { open_id: OWNER_OPEN_ID },
        context: { open_message_id: "om_dir1", open_chat_id: CHAT_ID },
        action: { tag: "button", value: { kind: "agy_relay", action: "toggle_relay", target: "bogus" } },
      },
      APP_ID,
    );
    assert.equal(toggleInvalidTarget?.kind, "toggle_relay");
    assert.equal("target" in toggleInvalidTarget!, false);

    assert.equal(
      decodeCardAction(
        {
          app_id: "cli_wrong",
          event_id: "evt_bad",
          operator: { open_id: OWNER_OPEN_ID },
          context: { open_message_id: "om_dir1", open_chat_id: CHAT_ID },
          action: { tag: "button", value: { kind: "agy_relay", action: "refresh_dir" } },
        },
        APP_ID,
      ),
      undefined,
    );

    const reply = buildCardActionReply({
      toast: { type: "success", content: "Done" },
      card: { schema: "2.0" },
    });
    assert.deepEqual(reply, {
      toast: { type: "success", content: "Done" },
      card: { type: "raw", data: { schema: "2.0" } },
    });
  });

  it("rewrites incoming type=card frames to event and restores type=card on ack", async () => {
    const receivedFrames: WsFrame[] = [];
    const sentFrames: WsFrame[] = [];
    const fakeWs = {
      async handleEventData(frame: WsFrame) {
        receivedFrames.push(frame);
        this.sendMessage({ ...frame, payload: new Uint8Array([1]) });
      },
      sendMessage(frame: WsFrame) {
        sentFrames.push(frame);
      },
    };

    enableCardFrames(fakeWs as unknown as WSClient);
    await fakeWs.handleEventData({
      headers: [{ key: "type", value: "card" }, { key: "message_id", value: "m1" }],
      payload: new Uint8Array([0]),
    });

    assert.equal(receivedFrames[0].headers[0].value, "event");
    assert.equal(sentFrames[0].headers[0].value, "card");

    await fakeWs.handleEventData({
      headers: [{ key: "type", value: "event" }],
      payload: new Uint8Array([0]),
    });
    assert.equal(receivedFrames[1].headers[0].value, "event");
    assert.equal(sentFrames[1].headers[0].value, "event");
  });

  it("splits long replies cleanly and escapes <at tags", () => {
    assert.equal(sanitizeAtTags("hi <at user_id=\"all\">all</at>"), "hi ＜at user_id=\"all\">all＜/at>");
    const longText = Array.from({ length: 10 }, (_, i) => `Paragraph ${i}: ${"a".repeat(600)}`).join("\n\n");
    const chunks = splitMessageChunks(longText, 1500);
    assert.ok(chunks.length >= 4);
    for (const chunk of chunks) {
      assert.ok(Array.from(chunk).length <= 1500);
    }
  });
});
