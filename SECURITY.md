# Security Policy

## Supported Versions

Security fixes target the latest `master` branch.

## Reporting a Vulnerability

Please use GitHub private vulnerability reporting for this repository. Avoid opening public issues for suspected vulnerabilities until they have been triaged.

We aim to acknowledge reports within 3 business days and will coordinate disclosure timing through the private advisory.


### People-chat agent tokens

The bridge enables dedicated people-chat agents only when explicitly configured.
Its mode-0600 session token file can still be read by another session with a
shell running as the same operating-system user. Outside the startup tool
check, the bridge accepts the token only during an active turn. The journal
independently scopes the bound device to its own chat. Posts require an open
call and are capped at five per call. The journal decides whether a post may
notify the other person, and how often. Those limits still apply if a local
process gets the token.

With Codex as the agent there is no session token: Codex asks the bridge over
its own pipe to run each call. Its sign-in is a separate one, in a mode-0600
file in the bridge state directory that the same user's sessions can read.
