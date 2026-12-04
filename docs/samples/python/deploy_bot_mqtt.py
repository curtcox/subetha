"""A chat bot over MQTT: answers `/deploy` in a SubEtha Chat workspace (spec/chat.md §3.5).

The bot speaks only MQTT. The `subetha-mqtt` gateway, run with the bot member's token, bridges the
command's topic `@acme/k_deploy` to an MQTT topic:

    [[topics]]
    topic = "@acme/k_deploy"
    mqtt_topic = "bots/deploy"

Register the command once (as a workspace admin), naming the bot member that answers it:

    subetha chat command set acme deploy --description "Deploy the app" \\
        --args '{"type":"object","properties":{"env":{"type":"string","enum":["staging","prod"]}},"required":["env"]}' \\
        --bot deploybot

When someone types `/deploy prod`, the relay publishes a `command` event on the command topic: its
`message` is the invocation (JSON: command, text, args, user, channel, thread, response_url). The
gateway delivers it here; the bot answers with a `response` event on the same MQTT topic. Its
`chat` header names the command it answers; `in_channel` posts in the channel, `ephemeral`
(the default) shows only to whoever ran it.

    pip install paho-mqtt
    MQTT_HOST=localhost MQTT_TOPIC=bots/deploy python deploy_bot_mqtt.py
"""
import json
import os

import paho.mqtt.client as mqtt

HOST = os.environ.get("MQTT_HOST", "localhost")
PORT = int(os.environ.get("MQTT_PORT", "1883"))
TOPIC = os.environ.get("MQTT_TOPIC", "bots/deploy")


def answer(inv: dict) -> tuple[str, str]:
    """What to say about an invocation, and where: `in_channel` or `ephemeral`."""
    env = inv["args"].get("env", "staging")
    if env == "prod" and not inv["args"].get("force") and inv.get("channel") != "ops":
        return "Production deploys run from #ops (or add `force=yes`).", "ephemeral"
    return f"Deploying to **{env}** for @{inv['user']} :rocket:", "in_channel"


def on_message(client: mqtt.Client, _userdata, msg: mqtt.MQTTMessage) -> None:
    try:
        event = json.loads(msg.payload)
    except ValueError:
        return
    chat = event.get("chat") or {}
    if chat.get("kind") != "command":  # our own answers, echoed by the broker, are responses
        return
    inv = json.loads(event["message"])
    text, visibility = answer(inv)
    print(f"/{inv['command']} {inv['text']} from @{inv['user']} -> {visibility}: {text}", flush=True)
    client.publish(TOPIC, json.dumps({
        "message": text,
        "content_type": "text/x-subetha-markdown",
        "chat": {"v": 1, "kind": "response", "target": event["id"], "visibility": visibility},
    }), qos=1)


def on_connect(client: mqtt.Client, _userdata, _flags, reason_code, _properties=None) -> None:
    print(f"connected to {HOST}:{PORT} ({reason_code}); waiting for /deploy on {TOPIC}", flush=True)
    client.subscribe(TOPIC, qos=1)


client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="deploy-bot")
client.on_connect = on_connect
client.on_message = on_message
client.connect(HOST, PORT)
client.loop_forever()
