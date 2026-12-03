# Security

To keep a security problem private until it's fixed, don't open an issue.
[Report it privately](https://github.com/meetsanctum/apple-home-connect/security/advisories/new)
on GitHub instead. Only the maintainers see the report, and anyone they ask to
help fix it.

Say what you found and how to make it happen again, with the library's version
and the box's model and software version.

Answers come in the report itself. Once a fix is released, the report is
published as an advisory, with credit to you if you'd like it.

## What this covers

Everything in this repository. The library talks to devices on the local
network, and a device there can pose as a box until it proves its keys, so
what a box sends counts as untrusted input: a way to make the library crash,
hang or use unbounded memory with data from the network is a security problem.
Fixes come in a new release, so report problems in the latest release or in
`main`.
