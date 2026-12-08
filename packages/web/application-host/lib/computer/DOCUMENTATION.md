# Computer Use admission and feedback

`ComputerService` owns desktop discovery, drivers, remote routing and human/Agent control. Each
desktop has one controller and can have multiple observers. [Computer drivers](../../../../computer-driver/README.md)

## Entrypoints and routes

| Responsibility | Entry |
| --- | --- |
| Desktop catalog, control and viewer | [computer-service.ts](computer-service.ts), [computer-automation.ts](computer-automation.ts) |
| Work assignments and requests | [computer-actor.ts](computer-actor.ts), [computer-request.ts](computer-request.ts) |
| Observations, actions and evidence | [observations.ts](observations.ts), [action-receipt.ts](action-receipt.ts), [computer-evidence.ts](computer-evidence.ts) |
| Native drivers and media | [desktop-drivers.ts](desktop-drivers.ts), [driver-host.ts](driver-host.ts), [desktop-media.ts](desktop-media.ts) |
| Linux desktop and VM lifecycle | [linux-desktop.ts](linux-desktop.ts), [vm-lifecycle.ts](vm-lifecycle.ts) |
| Authenticated API | [computer-routes.ts](computer-routes.ts) |

## Thread identity, tool surface and assignments

Computer tools operate within the calling conversation and execution. A child Agent can request access
from its parent or the user. A remote desktop's Host owns the assignment and validates the connection's
permissions. Independent desktops can be used concurrently.

## Semantic reads, actions and application automation

Agents can observe a desktop, query elements, act, await a state and control supported browser or Office
applications. Observations and element references belong to the selected desktop and execution. The
Computer view shows screenshots, activity and supported action feedback. Desktop files can be registered
as artifacts for download through their owning Host.

## Cancellation, human takeover and physical-control barrier

Users can explicitly take control, return control to Varin or stop automation. Takeover interrupts
active automation and releases its held input; handback requires a fresh observation. Action results
show whether input was rejected, dispatched, partially applied or remains uncertain.

## Catalog discovery and on-demand acquisition

The Computer catalog lists known local and remote desktops. Refresh discovers available targets, and
Probe checks the selected driver's capabilities. Selecting a catalog entry does not itself capture a frame.

## Dedicated Computer node

A standalone Computer node exposes desktop observation and optional control to an authorized coordinator.
[Deployment and pairing](../../../../../docs/ops/cloud-deployment.md#dedicated-computer-control-plane)

## Native drivers, capture sessions and visual feedback

Windows uses the native UIA driver; macOS uses Accessibility and ScreenCaptureKit; Linux uses X11 or
Wayland support. A viewer can observe the desktop while the controller performs work. Windows displays
local gesture feedback and a control bar; Linux and macOS show feedback in the viewer.
