# Lazurio App and Windows Firewall

At its first start on a Windows computer, Lazurio App's network helper may make Windows Firewall ask whether to let it receive connections. This page says why, what Cancel does, and what IT can set ahead. Issue: [#9](https://github.com/Lazurio/lazurio-app-v2/issues/9).

## Why Windows asks

The helper `lazurio-tailnet.exe` (in `%LOCALAPPDATA%\Programs\lazurio-app\resources\helpers`) joins the Organization's tailnets.

- **Its only TCP listener is local:** a proxy for the app on `127.0.0.1` (`helpers/tailnet/proxy.go`).
- **WireGuard binds UDP on every address**, a random port for IPv4 and one for IPv6, per tailnet. tsnet does this (`magicsock` in `tailscale.com`) and has no option to bind one address. Binding to loopback would cut WireGuard off from the other nodes.

Windows Firewall can ask about the UDP sockets. Allow needs an administrator.

## What Cancel does

The network keeps working:

- The helper reaches its control server and the DERP relay over outgoing TCP. An inbound rule does not touch that.
- Replies to the helper's own outgoing UDP pass even an inbound Block rule for the helper. A trial on Windows Server 2025 with the firewall on in every profile and an explicit inbound UDP Block rule for a program that binds like the helper still got its STUN reply (run 48567281181).
- Only UDP that a peer sends first is dropped. WireGuard's NAT traversal sends from both sides, so a direct path still forms where this computer sends first. Otherwise traffic goes through DERP, which is slower.

So people without administrator rights can choose Cancel. The exact wording of the prompt for a standard account is not yet confirmed on a real screen (QA scenario Q22, step A3).

## What IT can set ahead

**Our advice: set nothing.** The network works without a rule (above), and a rule here widens what can receive connections on the computer.

If IT still wants to spare people the prompt, an inbound rule that allows UDP for the helper removes it. Before setting one, IT should weigh three things:

- **Trust boundary:** the app installs per user, so the helper lives in the user's profile (`%LOCALAPPDATA%\Programs\lazurio-app`), a folder that user can write. Anything that runs with that user's rights can replace `lazurio-tailnet.exe` and then receive inbound UDP under the rule. The rule therefore trusts the user's whole account, not only Lazurio App.
- **Profiles are IT's choice:** decide on which network profiles the rule applies. The example below limits it to `Domain` and `Private` and leaves out `Public` (cafés, hotels), where unsolicited inbound traffic is most likely.
- **Not the same as Allow in the prompt:** an administrator who chooses Allow in Windows' prompt picks the networks there, and Windows creates its own rules, which may differ in profiles and protocols from the example.

Windows Firewall does not expand `%LOCALAPPDATA%` for each user, so the rule needs the full path for each user's profile, for example from a computer startup script or an Intune script that runs as SYSTEM:

```powershell
New-NetFirewallRule -DisplayName "Lazurio App network helper" -Direction Inbound -Action Allow -Protocol UDP `
  -Profile Domain,Private `
  -Program "C:\Users\<user>\AppData\Local\Programs\lazurio-app\resources\helpers\lazurio-tailnet.exe"
```

- **What the rule adds:** only that direct paths form when a peer sends first. Without it, traffic still flows, partly through DERP.
- **A fixed port** for such a rule is not offered today: the helper leaves tsnet's `Port` unset, so tsnet picks a random one. Setting a fixed port would be a later change of the helper.
- **Not verified:** the Allow rule itself has not been tried on a real computer.
