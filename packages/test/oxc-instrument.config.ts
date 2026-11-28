import { defineConfig } from 'oxc-instrument';

export default defineConfig({
  include: ['src/**/*'],
  outDir: 'dist-cov',
  runtime: 'oxc-instrument-traffic',
});
