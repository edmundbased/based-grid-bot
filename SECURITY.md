# Reporting issues

**Security issues** (anything that could leak a key, place orders nobody asked for, or leave orders behind that the
bot should have cancelled): please report them privately through GitHub's
[private vulnerability reporting](https://github.com/edmundbased/based-grid-bot/security/advisories/new) for this
repository, not in a public issue. Describe what you saw and how to reproduce it; we'll reply there.

**Everything else** (a bug, a question, an idea): open an issue at
<https://github.com/edmundbased/based-grid-bot/issues>.

Either way, **never paste an API key, a secret or a private key**, not even a testnet one, and redact them from logs
before you share them (the bots never print them, but your shell history or `env` output might). If a key may have
leaked, delete it at once on the API keys page of its network (<https://atlas-testnet.based.trade/api-keys> on testnet,
<https://atlas.based.one/api-keys> on mainnet): that stops it immediately.

Problems with the Based API itself (not with these bots) belong with the API; see <https://docs.based.trade>.
