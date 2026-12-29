// Infinity Remote (owner 2026-11-07, MusicApp/docs/WEB_REMOTE_PLAN.md): Settings › Remote access puts this Core in a room
// at player.anantarultimate.com (MusicApp/cloud/remote-worker), where an iPad or a phone with the room's link controls it —
// at home or away, no port forwarding (the Core connects out). Off by default.
#pragma once
#include "network/json.h"

#include <string>

class Library;

namespace remote {
void start(Library& lib, int port);  // follows the setting from now on (main, once)
json::Value status();                // {on, connected, peers, link, error}
json::Value set(const json::Value& v);  // {on} · {renew: true} = a new room and key: every link given out stops working
// an away display (displays.h): a device of kind "display" with this id — its requests reach displays::answer only, its
// events are its display state; not listed in status(). {relay, room, dev, secret}, null while Remote access is off
json::Value addDisplay(const std::string& id, const std::string& name);
void removeDevice(const std::string& id);
bool hasDevice(const std::string& id);
bool online(const std::string& id);  // a browser of it is open now
long long sessionsGen();             // moves whenever a browser opens or goes (displays::listVersion)

// AI assistants (ext.h, mcp.h; MusicApp/docs/MCP.md): an AI app's cloud reaches this Core through the same room, at
// mcp.anantarultimate.com/<id>. That traffic is NOT sealed (such a cloud speaks plain https): the room passes each MCP
// message on and keeps nothing. The connection is held while any assistant is on, even with Remote access off — then
// no paired device gets in (the room is told an empty list, a hello is refused).
std::string mcpAddress(const std::string& secretHex);  // the address the Owner pastes into the AI app (makes the room once)
void mcpChanged();                                     // an assistant was added, changed, turned off or removed
json::Value mcpStatus();                               // {connected, error?}: can an AI app reach this computer now
}  // namespace remote
