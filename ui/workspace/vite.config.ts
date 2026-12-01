import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const MY_AGENT_API = process.env.MY_AGENT_API_PROXY ?? process.env.MY_AGENT_API_PROXY ?? 'http://127.0.0.1:10200';

/**
 * mermaid → fastdom ships a UMD tail that calls an anonymous `define(...)` whenever a
 * global AMD loader exists. Monaco's CDN loader (@monaco-editor/loader) installs
 * `window.define`, and fastdom + its extensions land in one chunk, so the second
 * anonymous define throws "Can only have one anonymous define call per script file"
 * and mermaid fails to load (diagram blocks flicker). Neutralise only that AMD branch.
 */
const FASTDOM_ID_RE = /[\\/]node_modules[\\/]fastdom[\\/].*\.js$/;
function fastdomNoAmd(): Plugin {
  return {
    name: 'my-agent:fastdom-no-amd',
    enforce: 'pre',
    transform(code, id) {
      if (!FASTDOM_ID_RE.test(id.split('?')[0])) return null;
      if (!code.includes('typeof define')) return null;
      return { code: code.replace(/\(typeof define\)/g, '(typeof undefined)'), map: null };
    },
  };
}

export default defineConfig({
  plugins: [fastdomNoAmd(), react(), tailwindcss()],
  optimizeDeps: {
    rolldownOptions: { plugins: [fastdomNoAmd()] },
  },
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      '/chat': MY_AGENT_API,
      '/sessions': MY_AGENT_API,
      '/models': MY_AGENT_API,
      '/license': MY_AGENT_API,
      '/config': MY_AGENT_API,
      '/providers': MY_AGENT_API,
      '/attachments': MY_AGENT_API,
      '/skills': MY_AGENT_API,
      '/generate': MY_AGENT_API,
      '/outputs': MY_AGENT_API,
      '/admin': MY_AGENT_API,
      '/error-report': MY_AGENT_API,
      '/fs': MY_AGENT_API,
      '/workspace': MY_AGENT_API,
      '/projects': MY_AGENT_API,
      '/memory': MY_AGENT_API,
    },
  },
});
