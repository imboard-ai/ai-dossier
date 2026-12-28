# Getting Started with Dossier

Welcome! A dossier is an agent skill with a version and a signature (a `.ds.md` file), so everyone installs the same thing and can verify who wrote it and that it wasn't changed.

**New here? Follow the [Quick Start](quick-start.md).** It takes you from checking a signed skill to using it in Claude Code or Codex. The rest of this page covers setup and further reading.

## Learning Path After the Quick Start

1. **Try it** (2 min) — Inspect the [Hello World example](../../examples/test/hello-world.ds.md) and its signature
2. **Install the CLI** (2 min) — `npm install -g @ai-dossier/cli`
3. **Your first dossier** (10 min) — Follow the [tutorial](../tutorials/your-first-dossier.md)
4. **Browse examples** (5 min) — Explore [real-world dossiers](../../examples/)
5. **Go deeper** — Read the [Dossier Guide](../guides/dossier-guide.md) for concepts, schema, and security

## Installation

Use Node.js 22.23.4 or newer for both the stable (`latest`) and preview (`next`) npm channels. Check your runtime with `node --version`.

```bash
# Install globally
npm install -g @ai-dossier/cli
ai-dossier --version

# Or use without installing
npx @ai-dossier/cli --version
```

For MCP server integration, registry configuration, and authentication details, see [installation.md](installation.md).

## Verify Your First Dossier

```bash
ai-dossier verify https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/test/hello-world.ds.md
```

Without a global install, use this equivalent command.

```bash
npx @ai-dossier/cli verify https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/test/hello-world.ds.md
```

With an empty trust store, expect a valid checksum and signature followed by `BLOCK` (exit 1). The signer is unknown to your CLI. Verify the key independently before trusting it. This command does not run the example.

## Next Steps

- [Create your first dossier](../tutorials/your-first-dossier.md) — Step-by-step tutorial
- [Learn about the protocol](../reference/protocol.md) — How dossiers are verified and run
- [Explore example dossiers](../../examples/) — Real-world templates
- [Understand security model](../explanation/security-model.md) — Checksums, signatures, risk levels

## Need Help?

- Check the [FAQ](../explanation/faq.md) — Covers common questions and comparisons
- Browse [guides](../guides/) for specific tasks
- Ask questions in [GitHub Discussions](https://github.com/imboard-ai/ai-dossier/discussions)
