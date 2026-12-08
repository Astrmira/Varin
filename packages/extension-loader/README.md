# @varin/extension-loader

The Surface loader prepares and activates declarative, managed, isolated and trusted-native extension
contributions. Declarative contributions are available from the manifest; executable entrypoints start
on their declared activation events. [Extension architecture](../../docs/extensions.md)

A selected artifact's Surface contributions, services and styles belong to its active generation.
Updates prepare a candidate before replacing the current Surface. Failure leaves the current generation
available. Disablement withdraws that extension's contributions. Authenticated artifact loading and
capability access use the selected Host connection.

Surface hosts can provide local services through `externalServiceFactories`. Requirements identify their
realm and resolve through the Host's service routing. An extension may declare
`manifest.updateReadiness.surfaceEntrypoints` to coordinate selected Surface entrypoints with its Host
update. Trusted-native Host updates can require a restart. [Surface lifecycle](../extension-surface/README.md) ·
[Host updates](../extension-host/README.md#explicit-hostsurface-update-groups)
