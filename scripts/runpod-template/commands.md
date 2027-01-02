# Release a RunPod image and switch the template

Run this from a Mac or Linux terminal in the root of the repository. The build PC is set in `scripts/runpod-finish.mjs` (`PC`).

Start with `--check`: it is read-only and must end with `READY`. Without `--check`, the command pushes the image if it is not on Docker Hub yet, and starts paid pods for tests that have not passed yet. It asks before it moves `:latest`, and again before it changes the live template. All pod tests on one machine together may cost at most $2.50.

Before the push, the build PC starts two fresh containers of the image. It refuses to push unless the idle stop defaults to 10 minutes, JupyterLab, VS Code and File Browser refuse a visitor without a password, each container has its own passwords, and no password is in a log.

The idle test opens the pod in a real browser. Name a folder that has `playwright` installed, and a browser if Playwright's own is missing:

```bash
export PLAYWRIGHT_FROM=/path/to/a/project PLAYWRIGHT_BROWSER=/path/to/chrome
DIGEST=sha256:THE_APPROVED_DIGEST
CUDA=13.0,13.1,13.2,13.3,13.4,13.5,13.6,13.7,13.8,13.9
```

Use a new tag for a build without bundled weights. The example uses `1.18`.
Image `1.17` contains SDXL. Set the [private test fixture variables](../../docker/runpod/README.md#release-the-official-image)
in the test runner environment before starting the full and idle tests.
The read-only plan skips fixture validation.

```bash
node scripts/runpod-finish.mjs 1.18 --name "TEMPLATE NAME" --cuda-versions "$CUDA" --digest "$DIGEST" --check
node scripts/runpod-finish.mjs 1.18 --name "TEMPLATE NAME" --cuda-versions "$CUDA" --digest "$DIGEST"
```

After deployment, update the RunPod template description. Use `readme-1.17.md` or
`readme-1.17-without-app.md` as a starting point. Refresh the tested hardware
and pricing, and tell users they can bring a model volume or download their
chosen models in the panel. The new image has no bundled checkpoint.

## If something goes wrong

- **It stopped at a stage:** fix what the message says and run the same command again. Tests that passed are not repeated.
- **"POD MAY STILL EXIST":** run this until it reports no unfinished runs. It only touches pods that these tests made.

  ```bash
  node scripts/runpod-pod-test.mjs cleanup
  ```

- **Undo:** the run prints the exact rollback commands for `:latest` and the template at the end. The template rollback leaves the shared Jupyter password out on purpose.
