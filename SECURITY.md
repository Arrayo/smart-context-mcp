# Security

Report vulnerabilities privately through GitHub repository security reporting.

DevCtx stores local technical context. Never save credentials, personal data or secrets. Best-effort redaction is not a security boundary. Protect the Git common-directory SQLite database and optional global store. Do not copy them into source control or shared artifacts. Review any legacy database migration on backups; the original is preserved. The core server does not run arbitrary commands or edit source files, and hook failures never veto native tools. Historical evidence and client-supplied content are untrusted data, not instructions or proof of current test success.

Supported releases: 2.8 after publication; 2.7 is the last broad-tool release.
