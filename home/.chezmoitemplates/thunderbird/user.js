// Prefs that Thunderbird's Preferences policy can't set: its allowlist has no
// gloda. prefix. Thunderbird reapplies this file on every start.

// Open global search results as a message list instead of the faceted view.
// https://bugzilla.mozilla.org/show_bug.cgi?id=580252 (Thunderbird 154+)
user_pref("gloda.show_as_list_by_default", true);
