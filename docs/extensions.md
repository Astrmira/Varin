# Extensions & Runtime Composition

Extensions contribute tools, models, context services, event sources and workbench UI to Varin.
The Application Host owns installation, grants and Host execution; clients host Surface contributions.
[Authoring guide](ops/varin-extension-authoring.md) · [SDK](../packages/extension-sdk/README.md) ·
[Examples](../examples/extensions/README.md)

## Package Boundaries

| Package | Responsibility |
| --- | --- |
| [extension-contract](../packages/extension-contract/README.md) | Manifest, service and contribution contracts |
| [extension-host](../packages/extension-host/README.md) | Catalog, artifacts, grants and Host services |
| [extension-surface](../packages/extension-surface/README.md) | Surface contribution and service registries |
| [extension-loader](../packages/extension-loader/README.md) | Surface loading and activation |
| [extension-sdk](../packages/extension-sdk/README.md), [extension-react](../packages/extension-react/README.md) | Extension authoring and React mount adapter |
| [extension-builtins](../packages/extension-builtins/README.md) | Distribution-owned contributions |
| [extension-cli](../packages/extension-cli/README.md) | Authoring commands |

## Identity, Artifacts & Trust Model

Extensions run from managed artifacts with reviewed capability grants. Brokered Host extensions run
under the Host's OS account by default; operators can configure an [extension sandbox](ops/cloud-deployment.md#extension-sandboxes).
Surface extensions can run in a managed page or isolated iframe/worker. Trusted-native extensions run
in the Host or Surface realm. Each extension has revisioned, namespaced storage; scope names organize
data and do not provide per-user authorization.

## Plugin Center & Release Delivery

Settings offers discovery, installation, capability review and service routing. The public catalog
can be configured; the default is [Varin-plugins](https://github.com/Astrmira/Varin-plugins). Users can
preview GitHub, npm and uploaded archive releases before installation. New installations start disabled,
and built-in extensions update with Varin.

## Activation, Candidate Updates & Rollout

Extensions activate when their contributions or services are needed. An update is prepared as a
candidate before selection. Some extensions coordinate Host and Surface readiness; trusted-native
Host updates can require a restart. [Extension Host](../packages/extension-host/README.md)

## Service Routing & Runtime Composition

Service routing selects providers for the applicable scope. Extensions can contribute tools, model
protocols, drivers, policies, context preparation and deferred effects. Agent-authored extensions use
the same review and activation flow. The [SDK](../packages/extension-sdk/README.md) describes the
interfaces and [runtime](runtime.md) describes their use in conversation execution.

## Plugin Credentials & Durable Inbound Events

The Host credential owner scopes plugin credentials to the authenticated user, extension and connection.
Durable event sources deliver events through the Host and Catalog to schedules and watches. See
[SDK credentials](../packages/extension-sdk/README.md#scoped-host-credentials) and
[inbound event sources](../packages/extension-sdk/README.md#durable-inbound-event-sources).
