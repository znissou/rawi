## What Rawi does with a reply

**Claude Code writes:**

The retry loop is fixed. It gave up after one attempt, so a slow server looked like a failure. The change is in `src/net/client.ts:42`:

```ts
for (let attempt = 1; attempt <= 3; attempt++) {
  if (await send(request)) break;
}
```

All 18 tests pass, and a request now takes 350 ms.

**Rawi reads:**

The retry loop is fixed. It gave up after one attempt, so a slow server looked like a failure. The change is in client.ts, line 42:

TypeScript code, 3 lines.

All 18 tests pass, and a request now takes 350 milliseconds.

---

While Rawi reads, its status bar button shows the part it is on, such as **Rawi 1/2**. Click it to pause or resume. **Rawi: Stop**, **Skip Forward** and **Skip Back** are in the Command Palette.
