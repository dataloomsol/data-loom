# Data Loom redaction benchmark

This measures the import review's **Detect** handler in headless Chromium and the backend's exported `redact()` function in Node. Production code is unchanged. The benchmark does not execute the full upload, storage, or model inference paths.

## Run locally

1. Install the project's dependencies with `npm ci`.
2. Start Vite with `npx vite --host 127.0.0.1 --port 4177 --strictPort`.
3. Make the Playwright package and Chromium available. For example, install Playwright in a temporary directory, run its `playwright install chromium` command, and set `PLAYWRIGHT_MODULE` to the installed package directory. Set `CHROME_PATH` to use an existing Chrome binary instead.
4. Run `node benchmarks/redaction.mjs /tmp/dataloom-redaction-benchmark.json`. Set `BENCHMARK_URL` if using a different local URL.

## Method

The generated corpus has 480 records, one labeled candidate per record. The 24 shapes each have 20 variants. There are 300 sensitive candidates and 180 benign candidates, including synthetic emails, credentials, phones, names, addresses, and public lookalikes. Precision counts fully masked sensitive candidates among fully masked candidates and benign candidates that were edited. Recall counts fully masked candidates among all sensitive candidates. Partial masking contributes to missed positives and is reported separately. The false-positive rate is the share of benign candidates modified.

Speed uses the same approximately 1 MiB mixed input in both paths, with five warm-up runs and 50 timed iterations. Browser timings include the synchronous handler and DOM writes. Backend timings cover the function call. Neither includes network, file import, or page rendering. The recorded run used an Apple M5 and the runtime versions in the JSON.

These are fixture-specific results. The shape mix deliberately includes contact details and credentials outside the current rules, as well as benign lookalikes. The scores do not estimate real-world detection rates.
