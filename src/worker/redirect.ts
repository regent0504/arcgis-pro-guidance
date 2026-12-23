/** Worker at the site's old address: sends every request to the same path at the new address. */
const NEW_HOST = 'arcgis-guidance.regent0504.workers.dev';

export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    return new Response(null, {
      status: 301,
      headers: {
        Location: `https://${NEW_HOST}${url.pathname}${url.search}`,
        // Browser apps that call the API cross-origin need this on the redirect too.
        'Access-Control-Allow-Origin': '*',
      },
    });
  },
};
