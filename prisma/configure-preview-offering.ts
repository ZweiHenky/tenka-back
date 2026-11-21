async function main() {
  const action = process.argv[2];
  if (process.env.BILLING_PREVIEW_OFFERING_AUTH !== 'tenka-preview-offering-v2'
    || !['inspect', 'configure'].includes(action)) throw new Error('Use the protected preview offering runner');
  const { inspectPreviewOffering, configurePreviewOffering } = await import('../src/modules/billing/previewOffering');
  const result = action === 'inspect' ? await inspectPreviewOffering() : await configurePreviewOffering();
  console.log(JSON.stringify(result));
}
main().catch((error) => {
  const code = error instanceof Error && /^RC_CATALOG_[A-Z0-9_]+$/.test(error.message) ? error.message : 'RC_CATALOG_SETUP_FAILED';
  console.error(`Preview offering failed: ${code}`);
  process.exitCode = 1;
});
