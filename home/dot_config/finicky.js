// Finicky 4 config (https://github.com/johnste/finicky/wiki/Configuration-(v4)).

// Admin sign-ins open in this Firefox container. The "Open external links in a
// container" add-on handles ext+container: URLs and creates the container if
// it's missing.
const adminContainer = "nlopez-admin";

// OpenBao's admin and operator roles share authentik's "openbao" client, and
// the authorize URL carries no role name. Only the admin role sets max_age
// (homelab openbao/oidc.tf), so its presence marks an admin sign-in.
const isAdminOpenBaoSignIn = (url) =>
  url.host === "arsox.desertbluffs.com" &&
  url.pathname.startsWith("/application/o/authorize") &&
  url.searchParams.get("client_id") === "openbao" &&
  url.searchParams.has("max_age");

// IAM Identity Center sign-ins with a device code. Only aws-admin (homelab
// flake.nix) uses the device code flow; everyday `aws sso login` opens
// oidc.<region>.amazonaws.com/authorize instead.
const isAdminAwsSignIn = (url) =>
  (url.host.endsWith(".signin.aws") && url.pathname === "/platform/authorize") ||
  /^device\.sso\.[a-z0-9-]+\.amazonaws\.com$/.test(url.host);

export default {
  defaultBrowser: "Firefox",
  options: {
    hideIcon: true,
    // Writes every request, with debug-level entries, to ~/Library/Logs/Finicky.
    logRequests: true,
  },
  rewrite: [
    {
      match: (url) => isAdminOpenBaoSignIn(url) || isAdminAwsSignIn(url),
      url: (url) =>
        `ext+container:name=${adminContainer}&color=red&icon=fingerprint&url=${encodeURIComponent(url.href)}`,
    },
  ],
};
