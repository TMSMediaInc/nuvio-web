// Dev scraper for Nuvio Web. Runs inside the QuickJS sandbox in a Web Worker; its
// fetch() goes through the browser → /plugin/fetch bridge on the server, which is how
// we prove both the sandbox and the egress guard work end to end.
const BASE = "http://localhost:4174/dev";

async function getStreams(tmdbId, mediaType, season, episode) {
  // Touch the network through the bridge so the server log shows a /plugin/fetch hit.
  let note = "fetch bridge unavailable";
  try {
    const response = await fetch(`${BASE}/addon/manifest.json`);
    const manifest = await response.json();
    note = `bridge ok: ${manifest.name}`;
  } catch (error) {
    note = `bridge error: ${error && error.message ? error.message : String(error)}`;
  }
  const label = mediaType === "tv" ? `S${season}E${episode}` : `tmdb ${tmdbId}`;
  return [
    {
      name: "Dev Fixture",
      title: `Sample MP4 (${label}) — ${note}`,
      url: `${BASE}/media/sample.mp4`,
      quality: "720p"
    },
    {
      name: "Dev Fixture",
      title: `MKV via relay (${label})`,
      url: `${BASE}/media/sample-remux.mkv`,
      quality: "1080p"
    }
  ];
}

module.exports = { getStreams };
