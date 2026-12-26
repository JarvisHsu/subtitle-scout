# Security Policy

[中文](./SECURITY.zh.md)

## Reporting a vulnerability

Do not open a public issue for a credential leak, authentication bypass, arbitrary file write, path traversal, or data-loss bug. Report it privately through GitHub's **Private vulnerability reporting** (enabled for this repository): open the repository **Security** tab → **Report a vulnerability**, or go directly to <https://github.com/JarvisHsu/subtitle-scout/security/advisories/new>.

Include:

- A short description of the impact
- Reproduction steps that use synthetic paths and credentials
- The affected commit or release
- Any required configuration or provider assumptions

Do not include real API keys, passwords, media paths, private hostnames, or personal data in the report.

## Deployment safety

- Keep `.env` outside Git. Provider credentials are stored in the database by the setup wizard, not in environment variables — keep the data directory out of Git too.
- The default `docker-compose.yml` mounts only `./media` (override with `MEDIA_DIR`) at `/media` and sets `no-new-privileges:true`; it no longer mounts the host root by default. Browsing the whole host from the UI is opt-in via `docker-compose.hostroot.yml` (`-f docker-compose.yml -f docker-compose.hostroot.yml up -d`), which mounts `/:/hostroot` read-write — enable it only on a trusted host/LAN.
- The image runs as root by default (needed for arbitrary bind mounts). For a stricter setup, run it as a non-root user: `mkdir -p cache media && sudo chown -R 1000:1000 cache media`, then add `user: "1000:1000"` (or your UID:GID) to the `subtitle-scout` service in `docker-compose.yml`.
- Bind only the media paths the container needs when the dashboard is exposed to other users.
- Complete the administrator setup immediately after the first start.
- Keep the SubHD and Zimuku toggles (Settings → Providers) disabled unless you have reviewed the relevant provider terms and accept the risk.
