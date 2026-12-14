# Check your x402 endpoint like a buyer: three ways

Each way sends one request with no payment header and reads the 402 the way a buyer's agent does. Nothing is signed or paid. The findings use the same codes everywhere: `fix` means a buyer's agent may not be able to pay as listed, `note` is worth a look, `ok` was checked and matched. How to fix each code: https://agent402index.com/fix/ (or [x402-402-fixes.md](x402-402-fixes.md) in this repo).

Internal review only, not independently audited.

## 1. Before you deploy: one command

```bash
npx -y @bondprobe/check402 https://api.example.com/x402/report
```

It is the `check` command of `@bondprobe/pay-server` as one file with no dependencies, so `npx` starts in seconds. Add `--discovery` to also read `/openapi.json` and `/.well-known/x402` on the same origin. The command exits with code 1 when there is at least one `fix` finding and 0 otherwise, so a script can stop on it.

Example: a listed URL that answers with a redirect prints

```text
fix  redirect  Answered HTTP 308 (redirect to "https://api.example.net/x402/report"). Buyers check the domain on each hop; list the final URL.
```

and the fix is to list the final URL in your catalog entry and in the 402's `resource`.

## 2. After you deploy: your host page on the BondProbe Index

Open `https://agent402index.com/host?h=<your host>` (a pasted endpoint URL works too). If the latest daily run found something, the page starts with **What to fix, then check again**:

- each fix code with how many of your endpoints have it, linked to its fix page;
- the check command above, filled in with one of your URLs;
- a **Check … now** button that runs the same check from the browser (free, 5 checks per day per visitor; one GET with no payment header).

The page itself changes after the next daily run reads your endpoints again. A host with many endpoints gets each one checked in turn over later days.

## 3. On every deploy: fail the build on a fix finding

GitHub Actions, after your deploy step:

```yaml
  x402-check:
    runs-on: ubuntu-latest
    needs: deploy
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Read the 402 like a buyer (nothing is signed or paid)
        run: |
          for u in \
            https://api.example.com/x402/report \
            https://api.example.com/x402/search; do
            npx -y @bondprobe/check402 "$u" || exit 1
          done
```

Use URLs of endpoints that answer a plain GET with 402. A POST-only route can be checked from the command line with its method and body (`--post '{"q":"test"}'`; see `npx -y @bondprobe/check402 --help`).

## README badge

Your host page shows a badge with counts only (one color for every host):

```markdown
[![x402 Index](https://agent402index.com/badge/api.example.com.svg)](https://agent402index.com/host?h=api.example.com)
```

## Leaving the index

To have a host left out, or to report a wrong result, open an issue at https://github.com/bondprobe/bondprobe/issues with the host name. What the checker sends and how to stop it with robots.txt: https://agent402index.com/bot.
