# GPS Speedometer – deploy folder

Upload ALL files in this folder to the SAME place on an HTTPS host (Netlify Drop, GitHub Pages, Cloudflare Pages, Vercel):

- index.html  (app: HTML + CSS + JS + Leaflet, all in one file)
- sw.js, manifest.webmanifest
- icon.svg, icon-192.png, icon-512.png, icon-maskable-512.png, apple-touch-icon.png

Open the https:// link on the phone, allow Location, then Install / Add to Home screen.
If an old version was installed earlier: uninstall it once (or clear site data) so the new service worker (v5) takes over.
Source files (separate styles.css / app.js) are in the src/ folder; rebuild index.html by inlining them.
