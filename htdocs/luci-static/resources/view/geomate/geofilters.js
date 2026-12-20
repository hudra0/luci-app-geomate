'use strict';
'require view';
'require form';
'require uci';
'require ui';
'require fs';
'require dom';
'require rpc';
'require validation';

var callGetGeolocationStatus = rpc.declare({
    object: 'luci.geomate',
    method: 'getGeolocationStatus',
    expect: { status: {} }
});

// LAN devices for the Source IP suggestions (same calls as LuCI's Static Leases page). The
// luci-app-geomate ACL grants both; a ubus error such as "Access denied" resolves to {}
var callHostHints = rpc.declare({
    object: 'luci-rpc',
    method: 'getHostHints',
    expect: { '': {} }
});

var callNetworkDevices = rpc.declare({
    object: 'luci-rpc',
    method: 'getNetworkDevices',
    expect: { '': {} }
});

// Staged changes of this session. Unlike uci.changes(), a ubus error rejects instead of
// resolving to {}, which would look like "nothing staged" (same call as in view.js)
var callUciChanges = rpc.declare({
    object: 'uci',
    method: 'changes',
    expect: { changes: {} },
    reject: true
});

// Store geolocation status globally for access in render functions
var geoStats = null;

// Seconds between two status requests while a full geolocation runs
var GEOLOCATION_POLL = 10;

// The Geolocation Status widget (its node as rendered last and the function that builds its
// content), the Manual Geolocation button as rendered last, the note next to it and whether the
// form is read-only, the next status request, and the replies in a row without the running
// field during a watch
var geoStatusNode = null, geoStatusContent = null, geoButton = null, geoButtonNote = null, geoReadonly = false;
var geoTimer = null, geoChecking = false, geoUnknown = 0;

// The IPs/Located option of the filter grid, set in render
var geoCounts = null;

// Source IP suggestions and host names (hostChoices), loaded with the page
var hosts = { keys: [], labels: {}, names: {} };

// The router's own addresses (ownAddresses), loaded with the page; none without the permission
var routerAddrs = {};

// Staged changes of this LuCI session (uci changes): loaded with the page and again after every
// save of the form. The backend sees only what Save & Apply has committed
var pending = {};

// Format seconds to human readable string
function formatTime(seconds) {
    if (seconds < 60) return seconds + ' sec';
    if (seconds < 3600) return Math.floor(seconds / 60) + ' min';
    return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'min';
}

// Suggested IP list path for a filter name (same rule as in view.js)
function ipListPath(name) {
    return '/etc/geomate.d/' + name.toLowerCase().replace(/[^a-z0-9]/g, '_') + '_servers.txt';
}

// Filter names the backend supports in nft set and file names (filter_set_name in geomate.sh
// and luci.geomate, FILTER_NAME_RE in view.js)
var FILTER_NAME_RE = /^[\w .-]+$/;

// Check a filter name. The backend skips a filter whose name has other characters, so a saved
// name fails too. A name other than the saved one must not start or end with a space (the map
// dialog and Create Empty List trim names, so they could not reach that filter) and must not
// clash with the name of another filter (others): a space and '_' give the same nft set name,
// so 'A B' and 'A_B' would share their sets, and names match without regard to case (the map's
// region dialog uses the same rule, filterKey in view.js). Returns true or the error text
function checkFilterName(name, saved, others) {
    var key = function(n) { return String(n).toLowerCase().replace(/ /g, '_'); };
    var clash;

    if (!FILTER_NAME_RE.test(name))
        return _('Use only letters, digits, spaces, "_", "." and "-"');
    if (name === saved)
        return true;
    if (/^\s|\s$/.test(name))
        return _('The name must not start or end with a space.');

    clash = others.filter(function(n) { return n != null && key(n) === key(name); })[0];
    return (clash == null) || _('Name conflicts with filter %s.').format(clash);
}

// What is wrong with an IP list path, null if nothing. The service takes the path as it is: a
// space at either end names a different file (a leading one even a relative path)
function listPathError(path) {
    path = String(path);
    if (/[\r\n]/.test(path))
        return _('The path must be on one line.');
    if (/^\s|\s$/.test(path))
        return _('The path must not start or end with a space: the service would use a different file.');
    if (path.charAt(0) != '/')
        return _('The path must start with "/".');
    return null;
}

// The message of an error without the stack trace, which L.raise() appends to RPC errors (same
// as in view.js)
function errorText(err) {
    return String((err && err.message) || err).split('\n')[0];
}

// Radius in meters of a region 'circle:<lat>:<lon>:<radius in meters>', or null when the string
// is no valid circle (finite numbers, |lat| <= 90, |lon| <= 180, radius >= 1)
function parseRegion(region) {
    var p = String(region).split(':');

    if (p.length !== 4 || p[0] !== 'circle' || !p.slice(1).every(function(x) { return /^-?\d+(\.\d+)?$/.test(x); }))
        return null;

    return (Math.abs(p[1]) <= 90 && Math.abs(p[2]) <= 180 && +p[3] >= 1) ? +p[3] : null;
}

// The regions of a filter as the service reads them. A hand-written 'option allowed_region'
// (a string) counts as no region: the service start and luci.geomate read only the list
function regionList(section_id) {
    var v = uci.get('geomate', section_id, 'allowed_region');
    return Array.isArray(v) ? v : [];
}

// Regions written as 'option allowed_region', which the service start skips
function regionIsOption(section_id) {
    return typeof uci.get('geomate', section_id, 'allowed_region') == 'string';
}

// Radius for the grid: '436 km', '0.5 km'
function formatRadius(meters) {
    var km = meters / 1000;
    return _('%s km').format(km >= 10 ? Math.round(km) : Math.round(km * 10) / 10);
}

// Entries of src_ip, src_port or dest_port as the config has them, split at white space like
// the service does. A port 'any' is no restriction (an option that says only 'any' adds no
// match to the rule). A Source IP address gets the name a host hint has for it; the
// exceptions ('!' or '!=', also written apart from the address) follow the other entries as
// one 'except a, b', or 'any except a, b' without other entries
function matchItems(section_id, option) {
    var value = uci.get('geomate', section_id, option), items = [], except = [];

    if (option != 'src_ip')
        return L.toArray(L.toArray(value).join(' ')).filter(function(v) { return v !== 'any'; }).join(', ');

    srcIpEntries(value).forEach(function(v) {
        var m = /^(!=?)?(.*)$/.exec(v),
            addr = hosts.names.hasOwnProperty(m[2]) ? '%s (%s)'.format(m[2], hosts.names[m[2]]) : m[2];

        (m[1] ? except : items).push(addr);
    });
    if (except.length)
        items.push((items.length ? _('except %s') : _('any except %s')).format(except.join(', ')));
    return items.join(', ');
}

// The backend reports this feature token ('capabilities' of getGeolocationStatus, from
// '/etc/geomate.sh capabilities'). Unknown, as with an older backend or a failed request,
// counts as not supported
function hasCapability(token) {
    return !!geoStats && Array.isArray(geoStats.capabilities) && geoStats.capabilities.indexOf(token) > -1;
}

// The seconds a backend with the check_interval token uses for a value of the global option
// check_interval: like the backend, a missing or non-numeric value counts as 1800 and a number
// is clamped to 300-3600
function intervalSeconds(value) {
    if (!/^[0-9]+$/.test(value != null ? String(value) : ''))
        return 1800;
    return Math.min(3600, Math.max(300, +value));
}

// Seconds between two checks of the service (harvest and geolocation trigger) for a value of
// check_interval and an operational mode. Only a backend with the check_interval token reads the
// option; older ones check every 1800 s. Static mode does not use it: its loop runs the trigger
// once an hour, and its text stays as it was before the option
function checkInterval(value, mode) {
    return (hasCapability('check_interval') && mode !== 'static') ? intervalSeconds(value) : 1800;
}

// Choice text of frequent geolocation: new servers are looked up once per check interval, every
// second check after a run without new servers
function frequentLabel(interval) {
    return _('Frequent - Update every %d-%d minutes').format(Math.round(interval / 60), Math.round(interval / 30));
}

// Set the text of frequent geolocation in the open form from the check interval and the
// operational mode selected there, before they are saved
function updateFrequentLabel(map, section_id) {
    var formValue = function(name) {
        var opt = map.lookupOption(name, section_id);
        return opt ? opt[0].formvalue(opt[1]) : null;
    };
    var mode = map.lookupOption('geolocation_mode', section_id),
        widget = mode ? mode[0].getUIElement(mode[1]) : null,
        choice = widget ? widget.node.querySelector('option[value="frequent"]') : null;

    if (choice)
        choice.textContent = frequentLabel(checkInterval(formValue('check_interval'), formValue('operational_mode')));
}

// A full geolocation (manual or daily) is running. A missing field (older backend) is unknown
// and counts as no run
function geolocationRunning() {
    return !!geoStats && geoStats.geolocation_running === true;
}

// How long the running full geolocation runs, for the status line and the button note
function runningText() {
    return (geoStats.geolocation_running_for != null)
        ? _('Running for %s').format(formatTime(geoStats.geolocation_running_for))
        : _('Running');
}

// The status line of a running full geolocation, null without one
function runningLine() {
    if (!geolocationRunning())
        return null;

    return E('div', { 'style': 'padding-top: 8px;' }, [ E('strong', {}, _('Geolocation:')), ' ', runningText() ]);
}

// The status section's content: the running line (if any) on top of the regular status
function geolocationStatusContent() {
    return [ runningLine(), geoStatusContent() ].filter(Boolean);
}

// Puts the counts of geoStats into the IPs/Located column of the filter grid: LuCI fills the
// cells of the grid only when it renders the form, so they would keep the counts the page
// loaded with
function showFilterCounts() {
    if (!geoCounts)
        return;

    geoCounts.section.cfgsections().forEach(function(sid) {
        var cell = geoCounts.map.findElement('tr[data-sid="%s"] > td[data-name="_ip_stats"]'.format(sid));

        if (cell)
            dom.content(cell, [ geoCounts.textvalue(sid) ]);
    });
}

// Puts geoStats into the status section and the filter grid, and locks the Manual Geolocation
// button during a run
function showGeolocationStatus() {
    if (geoStatusNode && geoStatusContent)
        dom.content(geoStatusNode, geolocationStatusContent());
    showFilterCounts();
    lockGeolocationButton();
}

// A read-only session keeps its button disabled when no run is going. During a run a note next
// to the button says why it is disabled: a tooltip alone shows on hover only, not on a phone
function lockGeolocationButton() {
    if (geoButton) {
        geoButton.disabled = geolocationRunning() || geoReadonly;
        if (geolocationRunning())
            geoButton.setAttribute('title', _('Geolocation is already running.'));
        else
            geoButton.removeAttribute('title');
    }
    if (geoButtonNote) {
        geoButtonNote.textContent = geolocationRunning() ? runningText() : '';
        geoButtonNote.hidden = !geolocationRunning();
    }
}

// During a run the page asks for the status every GEOLOCATION_POLL seconds, not while the tab
// is hidden; a tab that becomes visible asks at once (see render). A failed request, as while
// the service restarts at the end of a run, is tried again
function watchGeolocation() {
    window.clearTimeout(geoTimer);
    geoTimer = geolocationRunning() ? window.setTimeout(checkGeolocation, GEOLOCATION_POLL * 1000) : null;
}

function checkGeolocation() {
    geoTimer = null;
    if (geoChecking || document.visibilityState == 'hidden')
        return;

    geoChecking = true;
    callGetGeolocationStatus().then(function(stats) {
        stats = stats || {};

        // A lock without its PID yet (the moment a run takes it) reads as unknown: during a
        // watch on a backend with geolocate_status the run counts as going for a few replies
        var caps = Array.isArray(stats.capabilities) ? stats.capabilities : [];
        if (stats.geolocation_running == null && geolocationRunning()
                && caps.indexOf('geolocate_status') > -1 && ++geoUnknown <= 3)
            stats = Object.assign({}, stats, { geolocation_running: true,
                geolocation_running_for: geoStats.geolocation_running_for });
        else
            geoUnknown = 0;

        geoStats = stats;
        showGeolocationStatus();
        if (stats.geolocation_running === false)
            ui.addNotification(null, E('p', {}, _('Geolocation finished.')), 'info');
    }).catch(function(err) {
        console.log('Failed to load geolocation status:', err);
    }).finally(function() {
        geoChecking = false;
        watchGeolocation();
    });
}

// The router's own IPv4 addresses on every interface, WAN included, from luci-rpc
// getNetworkDevices, which lists each address as { address, netmask, ... }. Returns
// { address: true }, empty for a reply that is no object (a session without the permission)
function ownAddresses(devices) {
    var own = {};

    devices = L.isObject(devices) ? devices : {};
    Object.keys(devices).forEach(function(dev) {
        L.toArray(L.isObject(devices[dev]) ? devices[dev].ipaddrs : null).forEach(function(a) {
            if (L.isObject(a) && typeof a.address == 'string')
                own[a.address] = true;
        });
    });
    return own;
}

// Source IP suggestions from luci-rpc getHostHints, labelled like LuCI's Static Leases page:
// 'IP (name)', without a name 'IP (MAC)'. The router's own addresses (ownAddresses) and
// 127.0.0.0/8 are left out: a geo filter for them has no use. An address of two hosts counts
// once. Returns { keys: the addresses in numeric order, labels: { address: node }, names:
// { address: host name } }; a label is a node, because LuCI puts a string label in as HTML
// (same function in view.js, which reads the router's addresses inline)
function hostChoices(hints, devices) {
    var own = ownAddresses(devices), text = {}, names = {}, labels = {}, keys;

    hints = L.isObject(hints) ? hints : {};

    Object.keys(hints).forEach(function(mac) {
        var h = L.isObject(hints[mac]) ? hints[mac] : {};

        L.toArray(h.ipaddrs || h.ipv4).forEach(function(ip) {
            if (typeof ip != 'string' || !plainIPv4(ip) || /^127\./.test(ip) || own[ip] || text[ip])
                return;
            text[ip] = '%s (%s)'.format(ip, h.name || mac);
            if (h.name)
                names[ip] = h.name;
        });
    });

    keys = L.sortedKeys(text, null, 'addr');
    keys.forEach(function(ip) { labels[ip] = E('span', {}, [ text[ip] ]); });
    return { keys: keys, labels: labels, names: names };
}

// A dotted IPv4 address, every octet 0-255 without a leading zero: nft reads 010 as octal
function plainIPv4(s) {
    return validation.parseIPv4(s) != null && !/(^|\.)0\d/.test(s);
}

// An IPv4 address as a number, for comparing and sorting
function ipv4Number(ip) {
    return validation.parseIPv4(ip).reduce(function(n, o) { return n * 256 + o; }, 0);
}

// An entry of Source IP as geomate.sh (is_ipv4_entry) takes it: an IPv4 address, a.b.c.d/0-32
// or a range a.b.c.d-e.f.g.h whose first address is not above the last. nft rejects a dotted
// mask (a.b.c.d/255.255.255.0) and a range the other way round
function srcIpEntry(s) {
    var m = /^([\d.]+)(?:\/(3[0-2]|[12]?\d)|-([\d.]+))?$/.exec(s);

    if (!m || !plainIPv4(m[1]))
        return false;
    if (m[3] == null)
        return true;
    return plainIPv4(m[3]) && ipv4Number(m[1]) <= ipv4Number(m[3]);
}

// The entries of a Source IP value (a string, or an array of strings), split at white space.
// A '!' or '!=' written apart from its address joins it: the service reads '!= a.b.c.d' as
// one exception only when it is the whole value (same function in view.js)
function srcIpEntries(value) {
    return L.toArray(L.toArray(value).join(' ').replace(/(^|\s)(!=?)\s+/g, '$1$2'));
}

// Check a Source IP value against the saved one (both as srcIpEntries takes them). multi: the
// backend takes several entries and exceptions ('!' or '!=' before an entry). The unchanged
// saved value is valid, and so is one entry without '!' that it has: a filter saved before
// these checks stays savable. With several entries or an exception the service checks every
// entry and gives any other value to nft unchecked, so every entry must pass, saved ones too.
// Returns true or the error text
function checkSrcIp(value, saved, multi) {
    var entries = srcIpEntries(value), i, entry;

    saved = srcIpEntries(saved);
    if (entries.join(' ') === saved.join(' '))
        return true;
    if (!multi && entries.length > 1)
        return _('This Geomate backend supports one address only.');

    for (i = 0; i < entries.length; i++) {
        entry = entries[i];
        if (entries.length == 1 && entry.charAt(0) != '!' && saved.indexOf(entry) > -1)
            continue;
        if (!multi && entry.charAt(0) == '!')
            return _('This Geomate backend supports no exceptions.');
        if (!srcIpEntry(entry.replace(/^!=?/, '')))
            return _('Expecting: %s').format(_('IPv4 address, address/prefix or address range'));
    }
    return true;
}

// Add the text typed into the input of a Source IP widget as Enter would: the custom input of
// a dropdown loses it when the dropdown closes, and the plain input of a list without
// suggestions keeps it as one unsplit entry. Text that fails the check stays in the input and
// keeps the field invalid; a dropdown opens to show its error (same function in view.js)
function takeTypedEntry(widget) {
    var node = widget ? widget.node : null,
        input = node ? node.querySelector('.create-item-input, .add-item > input.cbi-input-text') : null,
        sb = input ? input.closest('.cbi-dropdown') : null;

    if (!input || !input.value.trim())
        return;
    // LuCI checks the input on keyup; the result also sets the valid state of the field
    input.dispatchEvent(new Event('keyup'));
    if (input.classList.contains('cbi-input-invalid')) {
        // After this click, which closes every dropdown
        if (sb)
            window.setTimeout(function() {
                var ul = sb.querySelector('ul'),
                    reveal = function() {
                        if (sb.hasAttribute('open') && input.classList.contains('cbi-input-invalid')) {
                            input.scrollIntoView({ block: 'nearest' });
                            input.focus();
                        }
                    };

                dom.findClassInstance(sb).openDropdown(sb);
                // openDropdown scrolls the list to the selected item in the next frame, and
                // focuses that item when a theme's transition of the list ends
                window.requestAnimationFrame(reveal);
                ul.addEventListener('transitionend', reveal, { once: true });
            }, 0);
        return;
    }
    if (sb)
        dom.findClassInstance(sb).createItems(sb, input.value);
    else
        widget.addItem(node, input.value, null, true);
    input.value = '';
    widget.triggerValidation();
}

// Make a ui.DynamicList add pasted 'a b' as two entries, like CBIDynamicMultiValueList in
// LuCI's tools/firewall.js (not loaded: luci-app-firewall is no dependency). A single entry
// keeps its label, e.g. a picked suggestion, unless the stored entry reads differently: typed
// '!= a.b.c.d' shows as '!=a.b.c.d' (same function in view.js)
function splitEntries(widget) {
    widget.addItem = function(dl, value, text, flash) {
        var values = srcIpEntries(value);

        values.forEach(function(v) {
            var label = (values.length == 1 && v === String(value).trim()) ? text : (this.choices || {})[v];

            ui.DynamicList.prototype.addItem.call(this, dl, v, dom.elem(label) ? label.cloneNode(true) : label, flash);
        }, this);
    };
    return widget;
}

// Source IP with several entries: a form.DynamicList whose widget splits pasted entries
var SrcIpList = form.DynamicList.extend({
    renderWidget: function(/* section_id, option_index, cfgvalue */) {
        var node = form.DynamicList.prototype.renderWidget.apply(this, arguments);

        splitEntries(dom.findClassInstance(node));
        return node;
    }
});

// The traffic a filter looks at, as the rule in the service is built from protocol, src_ip,
// src_port and dest_port: 'UDP from 192.168.2.208 port 3074, 3075'. A missing option adds no
// match, so 'Any traffic' is the filter without any. Ports without a protocol match TCP and
// UDP: the service has no port match without a protocol and adds both
function matchText(section_id) {
    var proto = String(uci.get('geomate', section_id, 'protocol') || '').trim().toUpperCase();
    var ips = matchItems(section_id, 'src_ip');
    var sport = matchItems(section_id, 'src_port');
    var dport = matchItems(section_id, 'dest_port');
    var from = (ips && sport) ? _('from %s port %s').format(ips, sport)
        : ips ? _('from %s').format(ips)
        : sport ? _('from port %s').format(sport) : '';
    var to = dport ? _('to port %s').format(dport) : '';

    if (!from && !to)
        return proto ? _('%s traffic').format(proto) : _('Any traffic');

    return [ proto || ((sport || dport) ? 'TCP/UDP' : _('Any protocol')), from, to ].filter(Boolean).join(' ');
}

// A word of the protocol option that the service takes as a protocol (build_base_rule in
// geomate.sh). A value with any other word is an nft expression written by hand
var PROTOCOL_RE = /^(tcp|udp|udplite|sctp|dccp|icmp|igmp|esp|ah|comp|gre|\d{1,3})$/;

// The service gives a filter no rules (build_base_rule in geomate.sh, proto_only 2) when it
// names protocols but no port and no device: Source IP is empty or has exceptions only ('!').
// Such a match would cover the protocols for the whole network, the replies of the servers
// included. A port 'any' is no port; a filter without a protocol or with an nft expression
// as protocol is not checked there. The arguments are the values of the four options
function matchesWholeNetwork(protocol, srcIp, srcPort, destPort) {
    var words = L.toArray(protocol);
    var noPort = function(v) { v = L.toArray(v).join(' '); return v === '' || v === 'any'; };

    return words.length > 0 && words.every(function(w) { return PROTOCOL_RE.test(w); }) &&
        noPort(srcPort) && noPort(destPort) &&
        srcIpEntries(srcIp).every(function(entry) { return entry.charAt(0) == '!'; });
}

// The session has uncommitted changes in this section, or in this option of it
function isPending(sid, option) {
    return L.toArray(pending.geomate).some(function(change) {
        return change[1] === sid && (option == null || change[2] === option);
    });
}

// The running service reports nft errors for this filter. The error log may hold the name with
// spaces replaced by underscores
function hasNftError(name) {
    return !!geoStats && L.toArray(geoStats.nft_error_filters).some(function(n) {
        return n === name || n === name.replace(/ /g, '_');
    });
}

// A status line under the button of a form.Button option, in opt.status
function withStatus(opt) {
    var renderWidget = opt.renderWidget;

    opt.renderWidget = function() {
        var nodes = renderWidget.apply(this, arguments);

        this.status = E('div', { 'class': 'cbi-value-description' });
        nodes.appendChild(this.status);
        return nodes;
    };
}

// Keep a saved value of a form.ListValue that is none of its choices as a choice of its own:
// the select would otherwise show another choice and the next save would write that one. A
// hand-written list counts as the service reads it, its entries joined by spaces. The own
// choice shows the value itself, or the text that labels (value: text) has for it
function keepOwnChoice(opt, labels) {
    var load = opt.load, choices = opt.keylist.length;

    opt.load = function(section_id) {
        var value = load.apply(this, arguments);

        if (Array.isArray(value))
            value = value.join(' ');

        // Without the own choice of the section loaded before
        this.keylist = this.keylist.slice(0, choices);
        this.vallist = this.vallist.slice(0, choices);

        if (value != null && value !== '' && this.keylist.indexOf(String(value)) < 0)
            this.value(value, labels && labels[value]);
        return value;
    };
}

// Make a missing or empty option of a form.ListValue read as its default, so that a save
// without a change of the select writes nothing: LuCI would otherwise write the default it
// shows. Only for a default the backend has too. Called with two arguments, cfgvalue stores
// the loaded value
function keepDefaultUnwritten(opt) {
    var cfgvalue = opt.cfgvalue;

    opt.cfgvalue = function(section_id) {
        var value = cfgvalue.apply(this, arguments);
        return (arguments.length > 1 || (value != null && value !== '')) ? value : this.default;
    };
}

// Filter name in the open modal, as typed
function formName(map, sid) {
    return String(map.lookupOption('name', sid)[0].formvalue(sid) || '').trim();
}

// Path of the IP list that the buttons of this option work on: the file name field, else the
// name suggested for the filter. Says why not in the option's status line and returns null
// when that is no IP list file in /etc/geomate.d
function listPath(opt, sid) {
    var name = formName(opt.map, sid),
        path = String(opt.map.lookupOption('ip_list', sid)[0].formvalue(sid) || '').trim() || (name ? ipListPath(name) : ''),
        error = null;

    // A file directly in /etc/geomate.d; '.' and '..' name a directory
    if (!/^\/etc\/geomate\.d\/(?!\.\.?$)[^\/]+$/.test(path))
        error = _('Choose a filter name or a list file in /etc/geomate.d/ first.');
    // Geo data files and the updater's md5 registries live there too
    else if (/\.(json|md5)$/i.test(path))
        error = _('%s is not an IP list file.').format(path);

    dom.content(opt.status, error ? [ error ] : null);
    return error ? null : path;
}

// Fill in the IP List File field and check it again: setValue does not, so a field marked
// invalid before would keep its red border and error tooltip until the next keyup, blur or Save
function setListPath(map, sid, path) {
    var widget = map.lookupOption('ip_list', sid)[0].getUIElement(sid);

    widget.setValue(path);
    widget.triggerValidation();
}

// The message for an IP list path that names a directory, such as /etc/geomate.d/runtime
function directoryError(path) {
    return _('%s is a directory, not an IP list file.').format(path);
}

// Write the chosen file as the IP list. A new file is written at once; an existing list is
// replaced only after the user confirmed
function uploadList(opt, sid, path, file) {
    var status = opt.status;

    var write = function() {
        dom.content(status, [ _('Uploading...') ]);
        return file.text().then(function(text) {
            return fs.write(path, text);
        }).then(function() {
            setListPath(opt.map, sid, path);
            dom.content(status, [ _('Uploaded %s to %s.').format(file.name, path) ]);
        }).catch(function(err) {
            dom.content(status, [ _('Failed to upload file: %s').format(errorText(err)) ]);
        });
    };

    return fs.stat(path).then(function(st) {
        if (st && st.type == 'directory')
            return dom.content(status, [ directoryError(path) ]);
        dom.content(status, [
            _('%s already exists. Replace it with %s?').format(path, file.name), ' ',
            E('button', { 'class': 'btn cbi-button-negative', 'click': write }, [ _('Replace') ]), ' ',
            E('button', { 'class': 'btn', 'click': function() {
                dom.content(status, [ _('Upload cancelled.') ]);
            } }, [ _('Cancel') ])
        ]);
    }, function(err) {
        if (err && err.name == 'NotFoundError')
            return write();
        dom.content(status, [ _('Cannot check %s: %s').format(path, errorText(err)) ]);
    });
}

// A public IPv4 address: none of the ranges the harvest skips (is_valid_public_ip in
// geomate.sh): 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16 and 224/3, and not in the
// carrier-grade NAT range 100.64/10, which the harvest keeps (a WAN behind CGNAT has one)
function publicIPv4(ip) {
    var o = validation.parseIPv4(ip);

    return !(o[0] == 0 || o[0] == 10 || o[0] == 127 || o[0] >= 224 || (o[0] == 169 && o[1] == 254) ||
        (o[0] == 172 && o[1] >= 16 && o[1] <= 31) || (o[0] == 192 && o[1] == 168) ||
        (o[0] == 100 && o[1] >= 64 && o[1] <= 127));
}

// An IP list cleaned for sharing: the address of each line without its time stamp (which shows
// when someone played), only public IPv4 addresses that are none of the router's own (own:
// { address: true }), each once, in numeric order. Returns { ips: the addresses, skipped: the
// lines left out, not counting empty ones }
function cleanList(text, own) {
    var seen = {}, ips = [], skipped = 0;  // seen: address -> number

    own = own || {};
    String(text).split('\n').forEach(function(line) {
        var ip = line.split(',')[0].trim();

        if (!line.trim())
            return;
        if (!plainIPv4(ip) || !publicIPv4(ip) || own[ip] || seen[ip] != null) {
            skipped++;
            return;
        }
        seen[ip] = ipv4Number(ip);
        ips.push(ip);
    });
    ips.sort(function(a, b) { return seen[a] - seen[b]; });
    return { ips: ips, skipped: skipped };
}

// Save the IP list, cleaned by cleanList, as a file of the same name with one address per line:
// the format of Upload List and of the shipped lists. Reads through cgi-download (needs the
// cgi-io download ACL and read access to the path), which has no size limit, unlike rpcd's
// file.read (fs.read), which refuses files of 256 KiB or more
function downloadList(opt, path) {
    var status = opt.status;

    dom.content(status, [ _('Loading...') ]);
    return fs.read_direct(path, 'text').then(function(text) {
        var list, link;

        if (!String(text).trim())
            return dom.content(status, [ _('%s is empty.').format(path) ]);

        list = cleanList(text, routerAddrs);
        if (!list.ips.length)
            return dom.content(status, [ _('%s has no public IPv4 addresses.').format(path) ]);

        link = E('a', {
            'href': URL.createObjectURL(new Blob([ list.ips.join('\n') + '\n' ], { 'type': 'text/plain' })),
            'download': path.replace(/^.*\//, ''),
            'style': 'display: none'
        });
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        // After the browser has taken the file
        window.setTimeout(function() { URL.revokeObjectURL(link.href); }, 60000);

        dom.content(status, [ list.skipped
            ? _('Downloaded %d addresses, left out %d lines: private or router addresses, duplicates and invalid entries.').format(list.ips.length, list.skipped)
            : _('Downloaded %d addresses.').format(list.ips.length) ]);
    }).catch(function(err) {
        var name = err ? err.name : null;

        if (name == 'NotFoundError')
            return dom.content(status, [ _('%s does not exist.').format(path) ]);
        if (name != 'PermissionError')
            return dom.content(status, [ _('Failed to read %s: %s').format(path, errorText(err)) ]);

        // cgi-download refuses a directory with the same status as a path the ACL denies. Look
        // the path up in its folder's listing: luci-base lets every session list, but only some
        // may stat
        var base = path.replace(/^.*\//, '');
        return fs.list(path.replace(/\/[^\/]*$/, '')).then(function(entries) {
            return (entries || []).some(function(e) { return e.name == base && e.type == 'directory'; });
        }, function() {
            return false;
        }).then(function(dir) {
            dom.content(status, [ dir ? directoryError(path) : _('No permission to read %s.').format(path) ]);
        });
    });
}

return view.extend({
    load: function() {
        return Promise.all([
            callGetGeolocationStatus().catch(function(err) {
                console.log('Failed to load geolocation status:', err);
                return null;
            }),
            L.resolveDefault(callUciChanges(), {}),
            L.resolveDefault(callHostHints(), {}),
            L.resolveDefault(callNetworkDevices(), {})
        ]).then(function(data) {
            geoStats = data[0] || null;
            pending = data[1] || {};
            hosts = hostChoices(data[2], data[3]);
            routerAddrs = ownAddresses(data[3]);
            return data;
        });
    },

    render: function() {
        var m, s, o, filters;

        // Create main configuration map for Geomate (no header - redundant with page title)
        m = new form.Map('geomate', '', '');

        // Saving the form reloads the configuration: fetch the staged changes again, so that the
        // status column does not call a change active that only waits for Save & Apply
        var loadMap = m.load, firstLoad = true;
        m.load = function() {
            var load = loadMap.apply(this, arguments);

            if (firstLoad) {
                firstLoad = false;
                return load;
            }
            return Promise.all([ load, L.resolveDefault(callUciChanges(), null) ]).then(function(data) {
                pending = data[1] || pending;
                return data[0];
            });
        };

        // **Geolocation Status Section** - Shows cycle and geolocation progress
        s = m.section(form.TypedSection, 'global', _('Geolocation Status'));
        s.anonymous = true;
        s.addremove = false;

        o = s.option(form.DummyValue, '_geolocation_status');
        // Built from nodes, not HTML strings. This widget replaces the rendering of DummyValue, which
        // takes a string value
        o.renderWidget = function() {
            if (!geoStats || !geoStats.timestamp)
                return E('em', {}, _('No geolocation data available. Start the service and wait for the first cycle.'));

            var opMode = geoStats.operational_mode || 'dynamic';
            var geoMode = geoStats.geolocation_mode || 'frequent';
            var notRun = function() { return E('em', {}, _('Not yet run')); };
            var lines = [];

            var line = function(title, text) {
                lines.push(E('div', { 'style': 'margin-bottom: 4px;' }, [ E('strong', {}, title), ' ', text ]));
            };

            // Cycle info (not shown for static mode)
            if (opMode !== 'static')
                line(_('Cycle:'), _('Last update %s ago, next in %s')
                    .format(formatTime(geoStats.last_update_ago || 0), formatTime(geoStats.next_cycle_in || 0)));

            // Frequent geolocation info (only in frequent mode)
            if (geoMode === 'frequent' && geoStats.geolocation) {
                var geoLastRun = geoStats.geolocation.last_run_ago || 0;
                line(_('Geolocation (frequent):'), (geoLastRun > 0 && geoLastRun < 86400)
                    ? _('Last %s ago, %d IPs queued').format(formatTime(geoLastRun), geoStats.geolocation.pending_ips || 0)
                    : notRun());
            }
            
            // Daily geolocation info (always shown)
            if (geoStats.geolocation_daily) {
                var dailyLastRun = geoStats.geolocation_daily.last_run_ago || 0;
                var dailyNextRun = geoStats.geolocation_daily.next_run_in || 0;
                line(_('Geolocation (daily):'), (dailyLastRun > 0 && dailyLastRun < 172800)
                    ? _('Last %dh ago, next in ~%dh').format(Math.floor(dailyLastRun / 3600), Math.floor(dailyNextRun / 3600))
                    : notRun());
            }

            return E('div', { 'style': 'padding: 8px 0;' }, lines);
        };

        // A running full geolocation goes on top; status requests during a run update the widget
        geoStatusContent = o.renderWidget;
        o.renderWidget = function() {
            geoStatusNode = E('div', {}, geolocationStatusContent());
            return geoStatusNode;
        };

        // A tab that becomes visible again asks at once for the status of a running geolocation
        document.addEventListener('visibilitychange', function() {
            if (document.visibilityState == 'visible' && geolocationRunning()) {
                window.clearTimeout(geoTimer);
                checkGeolocation();
            }
        });

        // **Global Settings Section**
        // This section contains the main configuration options for the Geomate service
        s = m.section(form.TypedSection, 'global', _('Global Settings'));
        s.anonymous = true;

        // **Enable Option**
        // Main switch to enable/disable the entire Geomate service
        o = s.option(form.Flag, 'enabled', _('Enable'),
            _('Enable or disable Geomate'));
        o.rmempty = false;

        // **Strict Mode Option**
        // When disabled, untracked connections are allowed. When enabled, all untracked connections are blocked
        o = s.option(form.Flag, 'strict_mode', _('Strict Mode'),
            _('When enabled, only known and allowed game servers are accessible. When disabled, both allowed and untracked server connections are permitted. ' +
              'Keep this disabled when you start using a new game or have no complete IP list - this allows Geomate to learn new server IPs ' +
              'while you play. Once Geomate has detected all/most required game servers and added them to its list, you can enable ' +
              'Strict Mode to fully apply your geographic filters.'));
        o.rmempty = false;

        // **Debug Level Option**
        // Controls the verbosity of logging: the four levels the backend knows. A missing option
        // is not written on save, and a hand-written value that is no level stays a choice of
        // its own
        o = s.option(form.ListValue, 'debug_level', _('Debug Level'),
            _('How much Geomate writes to the system log.'));
        o.value('0', _('0 - Minimal'));
        o.value('1', _('1 - Normal'));
        o.value('2', _('2 - Verbose'));
        o.value('3', _('3 - Very verbose'));
        o.default = '0';  // Same default as the backend
        o.rmempty = false;
        keepDefaultUnwritten(o);
        keepOwnChoice(o);

        // Manual Geolocation Button
        o = s.option(form.Button, '_manual_geolocation', _('Manual Geolocation'));
        o.inputtitle = _('Run Manual Geolocation');
        o.inputstyle = 'action';
        var renderButton = o.renderWidget;
        o.renderWidget = function(/* section_id, option_index, cfgvalue */) {
            // LuCI returns a fragment with the button inside, not the button itself
            var node = renderButton.apply(this, arguments);
            geoButton = node.querySelector ? node.querySelector('button') : null;
            geoButtonNote = E('span', { 'style': 'margin-left: 8px; opacity: 0.75;', 'hidden': '' });
            if (geoButton)
                node.appendChild(geoButtonNote);
            geoReadonly = !!((this.readonly != null) ? this.readonly : this.map.readonly);
            lockGeolocationButton();
            return node;
        };
        o.onclick = function(ev) {
            // A backend with geo_reload puts new geo data into the sets in place. Any other
            // one, or an unknown one, restarts Geomate at the end of the run
            var restart = hasCapability('geo_reload') ? [] : [
                E('li', {}, _('Temporarily affect the filtering of game servers')),
                E('li', {}, _('Disconnect you from your current game'))
            ];

            return ui.showModal(_('Manual Geolocation'), [
                E('div', { 'class': 'alert-message warning' }, [
                    E('strong', {}, _('Warning:')),
                    E('p', {}, _('Running manual geolocation may:')),
                    E('ul', {}, restart.concat([
                        E('li', {}, _('Take several minutes to complete')),
                        E('li', {}, _('Use API quota for IP geolocation'))
                    ]))
                ]),
                E('div', { 'class': 'right' }, [
                    E('button', {
                        'class': 'btn',
                        'click': ui.hideModal
                    }, _('Cancel')),
                    E('button', {
                        'class': 'btn cbi-button-positive',
                        'click': function() {
                            ui.hideModal();

                            // A newer backend starts the run in the background and refuses a
                            // second one (exit 3); the status section shows the run until it ends
                            if (hasCapability('geolocate_status'))
                                return fs.exec('/etc/geolocate.sh', [ 'start' ]).then(function(res) {
                                    if (res.code == 3) {
                                        ui.addNotification(null, E('p', {}, _('Geolocation is already running.')), 'info');
                                    }
                                    else if (res.code != 0) {
                                        throw new Error((res.stderr || res.stdout || '').trim() || _('Exit code %d').format(res.code));
                                    }
                                    else {
                                        ui.addNotification(null, E('p', {}, _('Manual geolocation process started. This process runs in the background and may take several minutes to complete.')), 'info');
                                    }
                                    // Running until the first status request, which comes after
                                    // the run has taken its lock
                                    geoStats = Object.assign({}, geoStats, { geolocation_running: true, geolocation_running_for: null });
                                    showGeolocationStatus();
                                    watchGeolocation();
                                }).catch(function(err) {
                                    ui.addNotification(null, E('p', {}, _('Failed to start geolocation process: ') + errorText(err)), 'error');
                                });

                            ui.addNotification(null, E('p', {}, _('Manual geolocation process started. This process runs in the background and may take several minutes to complete.')), 'info');
                            
                            return fs.exec_direct('/etc/geolocate.sh', [])
                                .catch(function(err) {
                                    ui.addNotification(null, E('p', {}, _('Failed to start geolocation process: ') + errorText(err)), 'error');
                                });
                        }
                    }, _('Proceed'))
                ])
            ]);
        };

        // **Operational Mode Option**
        // Choose between dynamic (automatic) and static (predefined) IP lists, or monitor mode,
        // which collects like dynamic but blocks nothing
        o = s.option(form.ListValue, 'operational_mode', _('Operational Mode'),
            _('Choose between dynamic (automatic) or static (predefined) IP lists. Monitor builds the lists like dynamic but blocks nothing.'));
        o.value('dynamic', _('Dynamic - Build IP lists automatically'));
        o.value('static', _('Static - Use predefined IP lists'));
        o.value('monitor', _('Monitor - Only visualize connections, no blocking'));
        o.default = 'dynamic';
        o.rmempty = false;
        // Static mode does not use the check interval (checkInterval)
        if (hasCapability('check_interval'))
            o.onchange = function(ev, section_id) { updateFrequentLabel(this.map, section_id); };

        // **Check Interval Option**
        // Seconds between two checks for new servers (checkInterval). Only for a backend that
        // reads it; same default as the backend
        if (hasCapability('check_interval')) {
            o = s.option(form.ListValue, 'check_interval', _('Check Interval'),
                _('How often Geomate adds newly seen servers to the IP lists and, with frequent updates, geolocates them. A shorter interval handles new servers sooner but writes to flash and uses CPU time more often. Not used in static mode.'));
            o.value('300', _('5 minutes'));
            o.value('600', _('10 minutes'));
            o.value('900', _('15 minutes'));
            o.value('1800', _('30 minutes'));
            o.value('3600', _('60 minutes'));
            o.default = '1800';
            o.rmempty = false;
            // A missing or empty option reads as the default, so a save without a change of this
            // select writes nothing: the backend has the same default, and a new line in the
            // config would cost a restart. Called with two arguments, it stores the loaded value
            var intervalValue = o.cfgvalue;
            o.cfgvalue = function(section_id) {
                var value = intervalValue.apply(this, arguments);
                return (arguments.length > 1 || (value != null && value !== '')) ? value : this.default;
            };
            // A hand-written value that is no choice stays a choice of its own: the select would
            // otherwise show the first choice and the next save would write it. Its text names
            // what the backend uses instead of a value outside 300-3600 or no number
            var loadInterval = o.load, intervalChoices = o.keylist.length;
            o.load = function(section_id) {
                var value = loadInterval.apply(this, arguments), seconds = intervalSeconds(value);

                this.keylist = this.keylist.slice(0, intervalChoices);
                this.vallist = this.vallist.slice(0, intervalChoices);

                if (value != null && value !== '' && this.keylist.indexOf(String(value)) < 0)
                    this.value(value, (String(seconds) === String(value))
                        ? _('%s seconds').format(value)
                        : _('%s (uses %d minutes)').format(value, seconds / 60));
                return value;
            };
            // The text of frequent geolocation follows the selected interval
            o.onchange = function(ev, section_id) { updateFrequentLabel(this.map, section_id); };
        }

        // **Geolocation Mode Option**
        // Choose how often to update IP geolocation data. The text of frequent geolocation comes
        // from the saved or staged check interval on every render of the form
        o = s.option(form.ListValue, 'geolocation_mode', _('Geolocation Update Mode'),
            _('Choose how often to update IP geolocation data'));
        o.value('frequent', frequentLabel(1800));
        o.value('daily', _('Daily - Update once per day'));
        o.default = 'frequent';
        o.rmempty = false;
        var renderMode = o.renderWidget;
        o.renderWidget = function(section_id) {
            this.vallist[this.keylist.indexOf('frequent')] = frequentLabel(checkInterval(
                uci.get('geomate', section_id, 'check_interval'), uci.get('geomate', section_id, 'operational_mode')));
            return renderMode.apply(this, arguments);
        };

        // **Keep on Firmware Upgrade Option**
        // Only for a backend that reads it. Same default as the backend: a checked box leaves a
        // missing option unwritten (Flag removes its default), a cleared one writes '0'
        if (hasCapability('preserve_files')) {
            o = s.option(form.Flag, 'preserve_files', _('Keep on Firmware Upgrade'),
                _('Keeps Geomate, its IP lists and geo data when the firmware is upgraded with "Keep settings".'));
            o.default = '1';
        }

        // **Geo Filters Section**
        // Main section for configuring individual geographic filters. The table shows only the
        // options that fit the page; the others are edited in the dialog of a filter
        s = m.section(form.GridSection, 'geo_filter', _('Geo Filters'));
        s.addremove = true;  // Allow adding and removing filters
        s.anonymous = true;
        s.modaltitle = function(section_id) {
            var name = uci.get('geomate', section_id, 'name');
            return name ? _('Filter %h').format(name) : _('New filter');
        };
        filters = s;

        // Enable/disable individual filters
        o = s.option(form.Flag, 'enabled', _('Enable'));
        o.editable = true;
        o.rmempty = false;
        o.default = '1';

        // Filter name identifier
        o = s.option(form.Value, 'name', _('Name'));
        o.rmempty = false;
        // Checked as typed: no trimming, no renaming. An empty name fails before validate
        o.validate = function(section_id, value) {
            var others = uci.sections('geomate', 'geo_filter').filter(function(f) {
                return f['.name'] !== section_id;
            }).map(function(f) { return f.name; });

            return checkFilterName(value, this.cfgvalue(section_id), others);
        };
        // The service keeps the geo data and the IPs it has looked up under the filter name
        // (<filter name>_geo_data.json, runtime/<filter name>_last_processed) and moves
        // neither: under a new name the filter starts without located servers and the list is
        // looked up again. A note under the field says so while the name of an existing filter
        // differs from the saved one. It is in the page only then: an empty description takes
        // room in some themes
        var renderName = o.renderWidget;
        o.renderWidget = function(section_id, option_index, cfgvalue) {
            var node = renderName.apply(this, arguments),
                note = E('div', { 'class': 'cbi-value-description' },
                    [ _('A renamed filter loses its located servers until the next geolocation. Run Manual Geolocation after Save & Apply to locate them at once.') ]);

            if (cfgvalue)
                node.addEventListener('input', function(ev) {
                    if (ev.target.value !== cfgvalue)
                        node.after(note);
                    else
                        note.remove();
                });
            return node;
        };

        // Reason in the status column and tooltip of the regions column for a hand-written
        // 'option allowed_region'
        var optionNote = _('Written as "option allowed_region" instead of "list allowed_region": the service start skips it and the map cannot show it.');

        // Status column - what the running service does with the filter. Staged changes are not
        // active before Save & Apply, and the service sees only what that has committed. A word
        // that needs a reason gets it as a line of small text below the words: a tooltip does
        // not show on a touch screen. The text wraps at a fixed width, so that a long reason
        // does not widen the column, and as an inline block it keeps the alignment the theme
        // gives the cell (Argon centers the cells of the grid)
        o = s.option(form.DummyValue, '_status', _('Status'));
        o.modalonly = false;
        o.textvalue = function(section_id) {
            var filterName = uci.get('geomate', section_id, 'name');
            var enabled = uci.get('geomate', section_id, 'enabled') === '1';
            var ipList = uci.get('geomate', section_id, 'ip_list');
            // The checks below read staged values: a staged change of the global switch
            // (service disabled) is unsaved for every enabled filter too
            var staged = isPending(section_id) || (enabled && isPending('global', 'enabled'));
            var words = [], notes = [];
            var problem = function(word, note) {
                words.push(word);
                if (note) notes.push(note);
            };

            // An enabled filter without a name goes on to "Invalid name": the service skips it
            if (!filterName && !enabled) return '–';
            if (!enabled && !staged) return _('Disabled');

            if (staged) words.push(_('Unsaved'));
            if (enabled) {
                // The service does not start while Geomate is disabled globally
                if (uci.get('geomate', 'global', 'enabled') !== '1') problem(_('Service off'), _('Geomate is disabled in the global settings.'));
                // The service skips a filter with such a name
                if (!FILTER_NAME_RE.test(filterName || '')) problem(_('Invalid name'), _('The service skips this filter. Use only letters, digits, spaces, "_", "." and "-".'));
                if (filterName && hasNftError(filterName)) problem(_('nftables error'), _('See /tmp/geomate_nft_errors.log on the router.'));
                if (regionIsOption(section_id)) problem(_('Region not a list'), optionNote);
                else if (!regionList(section_id).some(function(r) { return parseRegion(r) !== null; })) problem(_('No regions'));
                if (!ipList) problem(_('No IP list'));
                else if (listPathError(ipList)) problem(_('Invalid list path'), listPathError(ipList));
            }

            if (!words.length) return _('Active');
            return E('div', { 'style': 'display: inline-block; max-width: 20em; white-space: normal;' },
                [ words.join(', ') ].concat(notes.map(function(note) {
                    return E('div', { 'style': 'font-size: 90%; opacity: 0.75;' }, [ note ]);
                })));
        };

        // Match column - the traffic the filter looks at (the options are edited in the dialog)
        o = s.option(form.DummyValue, '_match', _('Match'));
        o.modalonly = false;
        o.textvalue = function(section_id) {
            return E('span', {}, [ matchText(section_id) ]);
        };

        // IP Stats column - shows geolocation progress per filter. A status request during or
        // at the end of a geolocation run updates the cells (showFilterCounts)
        o = s.option(form.DummyValue, '_ip_stats', _('IPs/Located'));
        o.modalonly = false;
        geoCounts = o;
        o.textvalue = function(section_id) {
            var filterName = uci.get('geomate', section_id, 'name');
            if (!filterName || !geoStats || !geoStats.filters) {
                return '-';
            }
            
            var stats = geoStats.filters[filterName];
            if (!stats) {
                return _('No data');
            }
            
            var total = stats.total_ips || 0;
            var geo = stats.geolocated || 0;
            
            // Geo data of IPs that left the list stays until the next full geolocation. Both
            // values are line counts (wc -l): a list without a final newline counts one IP less,
            // so one more geo data line than list lines proves nothing
            if (geo > total + 1) {
                return E('span', { 'title': _('At least %d geolocated IPs are no longer in the list.').format(geo - total - 1) },
                    [ _('%d (stale)').format(total) ]);
            }

            if (total === 0) {
                return '0';
            }
            
            // Show percentage of geolocated IPs
            var percent = Math.round((geo / total) * 100);
            
            if (percent >= 100) {
                return total + ' ✓';  // All geolocated
            } else {
                return total + ' (' + percent + '%)';  // Shows progress
            }
        };

        // Regions column - number and radii of the circles, with a link to the map
        o = s.option(form.DummyValue, '_regions', _('Regions'));
        o.modalonly = false;
        o.textvalue = function(section_id) {
            var regions = regionList(section_id);
            var radii = regions.map(parseRegion).filter(function(r) { return r !== null; });
            var parts = radii.map(formatRadius);
            var invalid = regions.length - radii.length;
            var nodes;

            if (regionIsOption(section_id)) return E('span', { 'title': optionNote }, [ _('Not a list') ]);
            if (!regions.length) return '–';

            if (invalid) parts.push(_('%d invalid').format(invalid));
            nodes = [ (radii.length == 1 ? _('1 circle') : _('%d circles').format(radii.length)) + ' · ' + parts.join(', ') ];
            if (radii.length)
                nodes.push(' ', E('a', { 'href': L.url('admin/services/geomate/view') + '#focus=' + encodeURIComponent(section_id) },
                    [ _('Show on map') ]));
            return E('span', {}, nodes);
        };

        // Geographic regions that are allowed for this filter. The description links the map
        // page in a new tab, so that the dialog keeps what was typed: LuCI puts the description
        // of an option into the dialog as HTML
        o = s.option(form.DynamicList, 'allowed_region', _('Allowed Regions'),
            _('Easier to edit on the <a href="%s" target="_blank" rel="noopener noreferrer">map</a>. A filter without regions does not filter by location.')
                .format(L.url('admin/services/geomate/view')));
        o.rmempty = true;
        o.modalonly = true;
        o.placeholder = 'circle:48.137:11.575:50000';
        o.validate = function(section_id, value) {
            return value === '' || parseRegion(value) !== null ||
                _('Expecting: %s').format(_('circle:<latitude>:<longitude>:<radius in meters>'));
        };

        // Protocol selection (TCP/UDP). The service has no default: a filter without the option
        // matches TCP and UDP on its ports, like the saved value 'tcp udp'. A new filter (no
        // saved name yet) gets UDP preselected, as in the map's filter dialog, and saved with
        // the dialog. A saved filter without the option loads as 'tcp udp', so that a save
        // without a change of the select writes nothing instead of narrowing the filter. That
        // value shows as 'TCP + UDP', any other saved value that is neither tcp nor udp as it
        // is written, each as a choice of its own. No other filter is offered 'TCP + UDP': an
        // older backend may not accept the value
        o = s.option(form.ListValue, 'protocol', _('Protocol'));
        o.value('tcp', 'TCP');
        o.value('udp', 'UDP');
        o.default = 'udp';
        o.rmempty = false;
        o.modalonly = true;
        var loadProtocol = o.load;
        o.load = function(section_id) {
            var value = loadProtocol.apply(this, arguments);
            return (value == null && uci.get('geomate', section_id, 'name')) ? 'tcp udp' : value;
        };
        keepOwnChoice(o, { 'tcp udp': 'TCP + UDP' });

        // Source IP: the devices the filter applies to, like the field "Source address" of
        // LuCI's firewall. Several entries and exceptions need a backend that reports
        // src_ip_multi; with any other one the field takes one address, as before. Written as
        // one option with the entries separated by a space, never as a UCI list. No datatype:
        // LuCI checks it before validate, and a saved value it rejects would block every save
        // of the dialog
        var multi = hasCapability('src_ip_multi');
        o = s.option(multi ? SrcIpList : form.Value, 'src_ip', _('Source IP'),
            (multi ? _('Devices this filter applies to. Empty: all devices. Put ! before an address to leave it out.')
                : _('Device this filter applies to. Empty: all devices.')) + ' ' +
            _('Use a static lease so the address stays the same.'));
        o.placeholder = multi ? _('-- add IP --') : _('any');
        o.rmempty = true;
        o.modalonly = true;
        hosts.keys.forEach(function(ip) { o.value(ip, hosts.labels[ip]); });
        // A saved value that is no suggestion: the combobox adds it to the shared keylist, which
        // would list it in the dialog of every other filter
        o.transformChoices = function() {
            if (this.keylist)
                this.keylist.length = this.vallist.length;
            return form.Value.prototype.transformChoices.call(this);
        };
        // The entries of an option or of a hand-written list, as one string or as an array
        o.load = function(section_id) {
            var v = srcIpEntries(form.Value.prototype.load.call(this, section_id));
            return !v.length ? null : multi ? v : v.join(' ');
        };
        o.write = function(section_id, value) {
            return form.Value.prototype.write.call(this, section_id, srcIpEntries(value).join(' '));
        };
        // Text typed without Enter counts too
        o.parse = function(section_id) {
            takeTypedEntry(this.getUIElement(section_id));
            return form.Value.prototype.parse.call(this, section_id);
        };
        // value '' is the check of the widget as a whole, any other value the text typed into
        // its input
        o.validate = function(section_id, value) {
            return checkSrcIp((value == null || value === '') ? this.formvalue(section_id) : value,
                this.cfgvalue(section_id), multi);
        };

        // Source port configuration. A filter the service would give no rules
        // (matchesWholeNetwork) is not saved. LuCI checks this field again after every change
        // in the dialog, and on Save after Source IP, which comes before it, has added text
        // typed without Enter. The other options count as the dialog has them, one that is
        // not in the dialog as saved
        o = s.option(form.Value, 'src_port', _('Source Port'),
            _('Local port of the game on the device. Empty: any port.'));
        o.datatype = 'list(neg(portrange))';
        o.placeholder = _('25200 25300 or 27015-27020');
        o.modalonly = true;
        o.validate = function(section_id, value) {
            var map = this.map;
            var field = function(name) {
                var opt = map.lookupOption(name, section_id);
                return opt ? opt[0].formvalue(section_id) : uci.get('geomate', section_id, name);
            };

            return !matchesWholeNetwork(field('protocol'), field('src_ip'), value, field('dest_port')) ||
                _('Set a port or a device in Source IP: the protocol alone would match the whole network.');
        };

        // Destination port configuration
        o = s.option(form.Value, 'dest_port', _('Destination Port'),
            _('Port of the game servers. Empty: any port.'));
        o.datatype = 'list(neg(portrange))';
        o.placeholder = _('25200 25300 or 27015-27020');
        o.modalonly = true;

        // Whitelist for specific IP addresses. No '!' entries: the backend skips them with an
        // error. The check applies to typed entries only, so a saved '!' entry stays in the
        // list until the user removes it and does not block saving the dialog
        o = s.option(form.DynamicList, 'allowed_ip', _('Allowed IPs'));
        o.datatype = 'list(ip4addr)';
        o.placeholder = _('1.2.3.4 or 1.2.3.0/24');
        o.rmempty = true;
        o.modalonly = true;

        // Blacklist for specific IP addresses, also inside the regions; the allowed IPs win. Only
        // with a backend that reports blocked_ip: an older one ignores the list. No '!' entries:
        // the backend skips them
        if (hasCapability('blocked_ip')) {
            o = s.option(form.DynamicList, 'blocked_ip', _('Blocked IPs'),
                _('Blocked even inside a region. Allowed IPs take precedence.'));
            o.datatype = 'list(ip4addr)';
            o.placeholder = _('1.2.3.4 or 1.2.3.0/24');
            o.rmempty = true;
            o.modalonly = true;
        }

        // Path to the IP list file. The three list buttons follow it
        o = s.option(form.Value, 'ip_list', _('IP List File'),
            _('File in which Geomate keeps the server IPs of this filter.'));
        o.rmempty = false;
        o.modalonly = true;
        // Only a changed path is checked: a saved one does not block saving the other options
        // (the status column names its problem)
        o.validate = function(section_id, value) {
            return value === this.cfgvalue(section_id) || listPathError(value) || true;
        };

        // Create Empty List button: only fills in the file name, and only into an empty field.
        // A path that is set stays, so the filter keeps its list
        o = s.option(form.Button, '_create_empty', _('Create IP List'));
        o.inputtitle = _('Create Empty List');
        o.inputstyle = 'apply';
        o.modalonly = true;
        withStatus(o);
        o.onclick = function(ev, section_id) {
            var name = formName(this.map, section_id),
                path = String(this.map.lookupOption('ip_list', section_id)[0].formvalue(section_id) || '').trim(),
                note = _('Geomate creates a missing file at its next start.');

            if (path)
                return dom.content(this.status, [ _('The IP List File is already set.') + ' ' + note ]);
            if (!name)
                return dom.content(this.status, [ _('Please specify a filter name first.') ]);

            setListPath(this.map, section_id, ipListPath(name));
            dom.content(this.status, [ note ]);
        };

        // Upload List button: writes the chosen file as the IP list, an existing list only
        // after confirmation
        o = s.option(form.Button, '_upload', _('Upload IP List'));
        o.inputtitle = _('Upload List');
        o.inputstyle = 'apply';
        o.modalonly = true;
        withStatus(o);
        o.onclick = function(ev, section_id) {
            var self = this;

            if (!listPath(this, section_id))
                return;

            // One hidden input per dialog, kept in the DOM: a detached input may lose its change event
            if (!this.fileInput || !this.fileInput.isConnected) {
                this.fileInput = E('input', { 'type': 'file', 'style': 'display: none', 'change': function(ev) {
                    var file = ev.target.files[0], path = listPath(self, section_id);

                    ev.target.value = '';
                    if (file && path)
                        uploadList(self, section_id, path, file);
                } });
                this.status.parentNode.appendChild(this.fileInput);
            }
            this.fileInput.click();
        };

        // Download List button: saves the IP list without time stamps, private addresses and
        // the router's own, for sharing or as a backup. Reading the list needs no write access,
        // so a read-only session can use it too
        o = s.option(form.Button, '_download', _('Download IP List'));
        o.inputtitle = _('Download List');
        o.inputstyle = 'apply';
        o.modalonly = true;
        o.readonly = false;
        withStatus(o);
        o.onclick = function(ev, section_id) {
            var path = listPath(this, section_id);

            return path ? downloadList(this, path) : null;
        };

        // IP expiry days - removes inactive IPs after specified days
        o = s.option(form.Value, 'ip_expiry_days', _('IP Expiry (Days)'),
            _('Automatically remove IPs not seen for this many days. Set to 0 to disable. ' +
              'Useful for games with dynamic servers where IPs change frequently.'));
        o.datatype = 'uinteger';
        o.placeholder = '0';
        o.default = '0';  // Default for existing filters: disabled
        o.rmempty = true;
        o.modalonly = true;

        return m.render().then(function(node) {
            // A run that was going on when the page loaded (manual or daily)
            watchGeolocation();

            // '#edit=<section>' (link of the map's region dialog) opens the dialog of that filter
            var edit = /^#edit=([^&]+)$/.exec(window.location.hash), sid = null;

            if (edit) {
                try { sid = decodeURIComponent(edit[1]); } catch (e) { sid = null; }
                window.history.replaceState(null, '', window.location.pathname + window.location.search);

                // After the view has put the form into the page
                if (sid && (uci.get('geomate', sid) || {})['.type'] === 'geo_filter')
                    window.setTimeout(function() { filters.renderMoreOptionsModal(sid); }, 0);
            }

            return node;
        });
    }
});
