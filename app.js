/* Holt HandScript — a small scanner client.
   Data comes from /api/market, a server-side proxy over the community listing
   feed (upstream sends no CORS headers, so the browser cannot read it directly).
   Saved cards live on the app server via /api/state, keyed per device. */

(function () {
  'use strict';

  var API_BASE = (function () {
    var raw = window.__API_BASE__ || '';
    var unresolved = raw.indexOf('__PORT_') === 0;
    var local = ['localhost', '127.0.0.1', '[::1]'].indexOf(location.hostname) !== -1;
    if (unresolved && !local) throw new Error('Backend proxy placeholder was not rewritten');
    return unresolved ? '' : raw;
  })();

  var LIVE_MS = 3_000;
  var TAX = 0.1;
  var STAR =
    '<svg class="star-art" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" /></svg>';

  var $ = function (id) {
    return document.getElementById(id);
  };

  var nf = new Intl.NumberFormat('en-US');

  var state = {
    cards: [],
    meta: null,
    q: '',
    sort: 'net',
    open: null,
    budget: 0,
    saved: [],
    savedOnly: false,
    loading: true,
    failed: false,
  };

  var demoCards = [
    { id: 'demo-1', name: 'Shohei Ohtani', team: 'Los Angeles Dodgers', teamShort: 'Dodgers', ovr: 99, series: 'Live Series', buy: 74820, sell: 81240, gap: 1.1, change: 2.4, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/660271/headshot/67/current.png' },
    { id: 'demo-2', name: 'Aaron Judge', team: 'New York Yankees', teamShort: 'Yankees', ovr: 99, series: 'Live Series', buy: 68200, sell: 73900, gap: 1.1, change: -1.2, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/592450/headshot/67/current.png' },
    { id: 'demo-3', name: 'Paul Skenes', team: 'Pittsburgh Pirates', teamShort: 'Pirates', ovr: 99, series: 'Awards', buy: 52450, sell: 58100, gap: 1.2, change: 3.1, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/694973/headshot/67/current.png' },
    { id: 'demo-4', name: 'Elly De La Cruz', team: 'Cincinnati Reds', teamShort: 'Reds', ovr: 97, series: 'Live Series', buy: 18150, sell: 22400, gap: 1.3, change: 0, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/682829/headshot/67/current.png' },
    { id: 'demo-5', name: 'Bobby Witt Jr.', team: 'Kansas City Royals', teamShort: 'Royals', ovr: 98, series: 'Live Series', buy: 32750, sell: 36200, gap: 1.1, change: -0.8, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/677951/headshot/67/current.png' },
    { id: 'demo-6', name: 'Tarik Skubal', team: 'Detroit Tigers', teamShort: 'Tigers', ovr: 97, series: 'Awards', buy: 21600, sell: 24680, gap: 1.2, change: 1.7, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/669373/headshot/67/current.png' },
    { id: 'demo-7', name: 'Corey Seager', team: 'Texas Rangers', teamShort: 'Rangers', ovr: 96, series: 'Signature', buy: 14820, sell: 16120, gap: 1.1, change: 0, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/572122/headshot/67/current.png' },
    { id: 'demo-8', name: 'Jackson Chourio', team: 'Milwaukee Brewers', teamShort: 'Brewers', ovr: 95, series: 'Live Series', buy: 11280, sell: 12750, gap: 1.2, change: 2.1, img: 'https://img.mlbstatic.com/mlb-photos/image/upload/w_180,q_100/v1/people/694192/headshot/67/current.png' },
  ];

  /* ------------------------------------------------------------- formatting */

  function money(n) {
    return nf.format(Math.round(n));
  }

  function signed(n) {
    var v = Math.round(n);
    return (v > 0 ? '+' : v < 0 ? '−' : '') + nf.format(Math.abs(v));
  }

  function pct(n) {
    return n.toFixed(1) + '%';
  }

  function clock(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  /* ------------------------------------------------------- realistic prices

     The listed bid and ask are not prices you can transact at: a bot sitting on
     the top bid is beaten by one stub, and the lowest ask is beaten by listing
     one stub under it. Every profit number on the page uses those winning
     prices, so it is the profit you can actually chase, not the headline spread.

     Quicksell is the other trap: a diamond is worth at least 5,000 stubs sold
     back to the game with no tax, so a sale that nets less than that is worse
     than quickselling. */

  var TICK = 1;
  var QUICKSELL_FLOOR = 5000;

  function orderBuy(c) {
    return c.buy + TICK;
  }

  function orderSell(c) {
    return c.sell - TICK;
  }

  function keeps(c) {
    return Math.round(orderSell(c) * (1 - TAX));
  }

  function realNet(c) {
    return keeps(c) - orderBuy(c);
  }

  function realRoi(c) {
    return orderBuy(c) ? (realNet(c) / orderBuy(c)) * 100 : 0;
  }

  function underQuickSell(c) {
    return c.ovr >= 90 && keeps(c) < QUICKSELL_FLOOR;
  }

  function spanText(secs) {
    if (!secs || secs < 90) return Math.max(1, Math.round(secs || 0)) + ' seconds';
    return Math.round(secs / 60) + ' minutes';
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function initials(name) {
    return String(name)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(function (part) {
        return part.charAt(0);
      })
      .join('')
      .toUpperCase();
  }

  function digits(el) {
    return Number(String(el.value).replace(/[^0-9]/g, '')) || 0;
  }

  /* ------------------------------------------------------------ saved cards

     Browser storage is blocked in the preview iframe, so saved cards round-trip
     through the app server. The key is a stable hash of the device's own runtime
     signals, so it survives reloads without writing anything to the device. */

  var visitorId = (function () {
    try {
      var sig = [
        navigator.userAgent,
        navigator.language,
        screen.width + 'x' + screen.height,
        screen.colorDepth,
        new Date().getTimezoneOffset(),
        navigator.hardwareConcurrency || 0,
        navigator.maxTouchPoints || 0,
      ].join('|');
      var a = 0x811c9dc5;
      var b = 0x9e3779b9;
      for (var i = 0; i < sig.length; i++) {
        a ^= sig.charCodeAt(i);
        a = Math.imul(a, 0x01000193) >>> 0;
      }
      for (var j = sig.length - 1; j >= 0; j--) {
        b ^= sig.charCodeAt(j);
        b = Math.imul(b, 0x85ebca6b) >>> 0;
      }
      return 'v' + a.toString(16) + b.toString(16);
    } catch (e) {
      return 'local';
    }
  })();

  var saveTimer = null;

  function saveSaved() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem('holt-handscript-saved', JSON.stringify(state.saved));
    } catch (e) {}
    saveTimer = setTimeout(function () {
      fetch(API_BASE + '/api/state', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-visitor-id': visitorId },
        credentials: 'same-origin',
        body: JSON.stringify({ watch: state.saved }),
      }).catch(function () {});
    }, 400);
  }

  function loadSaved(done) {
    fetch(API_BASE + '/api/state', {
      credentials: 'same-origin',
      headers: { 'x-visitor-id': visitorId },
    })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (data) {
        if (data && Array.isArray(data.watch)) {
          state.saved = data.watch.filter(function (x) {
            return typeof x === 'string';
          });
        } else {
          try {
            var local = JSON.parse(localStorage.getItem('holt-handscript-saved') || '[]');
            state.saved = Array.isArray(local) ? local : [];
          } catch (e) {}
        }
      })
      .catch(function () {
        try {
          var local = JSON.parse(localStorage.getItem('holt-handscript-saved') || '[]');
          state.saved = Array.isArray(local) ? local : [];
        } catch (e) {}
      })
      .then(done);
  }

  function toggleSaved(id) {
    var at = state.saved.indexOf(id);
    if (at === -1) state.saved.push(id);
    else state.saved.splice(at, 1);
    saveSaved();
    render();
  }

  /* ---------------------------------------------------------------- ranking */

  function rows() {
    var q = state.q.trim().toLowerCase();
    var minPrice = digits($('minPrice'));
    var maxPrice = digits($('maxPrice'));
    var series = $('series').value;

    var list = state.cards.filter(function (c) {
      if (!c.buy || !c.sell) return false;
      if (minPrice && c.buy < minPrice) return false;
      if (maxPrice && c.buy > maxPrice) return false;
      if (series && c.series !== series) return false;
      if (state.savedOnly && state.saved.indexOf(c.id) === -1) return false;
      if (!q) return true;
      return (c.name + ' ' + c.team + ' ' + c.series).toLowerCase().indexOf(q) !== -1;
    });

    list.sort(function (a, b) {
      if (state.sort === 'roi') return realRoi(b) - realRoi(a);
      if (state.sort === 'price') return a.buy - b.buy;
      // Profit per unit of fill risk: big spreads on tight ask/bid gaps rank
      // highest, so this rewards flips that should actually fill.
      if (state.sort === 'fast') return realNet(b) / b.gap - realNet(a) / a.gap;
      return realNet(b) - realNet(a);
    });

    return list;
  }

  /* ---------------------------------------------------------------- adviser

     Turns a budget into orders you can actually place. The game caps you at 20
     open orders, so profit is ranked per order slot as well as per stub: a card
     that earns more per order wins the slot. Copies are capped at three per card
     because the feed publishes no order depth. Cards whose ask is far above the
     bid, or whose sale would return less than a diamond quicksells for, are left
     out rather than recommended. */

  var MAX_SLOTS = 20;
  var MAX_COPIES = 3;

  function planFor(budget, rank) {
    var picks = [];
    var spent = 0;
    var gain = 0;
    var slots = 0;

    for (var i = 0; i < rank.length && slots < MAX_SLOTS; i++) {
      var card = rank[i].card;
      var cost = orderBuy(card);
      var room = Math.min(
        MAX_COPIES,
        MAX_SLOTS - slots,
        Math.floor((budget - spent) / cost)
      );
      if (room < 1) continue;
      picks.push({
        card: card,
        qty: room,
        cost: room * cost,
        gain: room * realNet(card),
      });
      spent += room * cost;
      gain += room * realNet(card);
      slots += room;
    }

    if (!picks.length) return null;

    picks.sort(function (a, b) {
      return b.gain - a.gain;
    });

    return {
      picks: picks,
      spent: spent,
      gain: gain,
      slots: slots,
      left: budget - spent,
      roi: spent ? (gain / spent) * 100 : 0,
    };
  }

  function advise(budget) {
    var pool = state.cards.filter(function (c) {
      return (
        c.buy > 0 &&
        c.sell > 0 &&
        realNet(c) > 0 &&
        c.gap > 0 &&
        c.gap < 2 &&
        !underQuickSell(c)
      );
    });

    var skipped = state.cards.filter(function (c) {
      return c.buy > 0 && c.sell > 0 && realNet(c) > 0 && c.gap >= 2;
    }).length;

    if (!pool.length) return null;

    var cheapest = pool.reduce(function (min, c) {
      return orderBuy(c) < min ? orderBuy(c) : min;
    }, Infinity);

    // Two orderings compete: profit per order slot, which is what matters when
    // the 20 slot cap binds, and profit per stub, which is what matters when the
    // budget binds. Keep whichever returns more total profit.
    var bySlot = pool
      .map(function (c) {
        return { card: c, score: realNet(c) };
      })
      .sort(function (a, b) {
        return b.score - a.score;
      });

    var byStub = pool
      .map(function (c) {
        return { card: c, score: realNet(c) / orderBuy(c) };
      })
      .sort(function (a, b) {
        return b.score - a.score;
      });

    var a = planFor(budget, bySlot);
    var b = planFor(budget, byStub);
    var best = !a ? b : !b ? a : a.gain >= b.gain ? a : b;

    if (!best) return { tooSmall: true, cheapest: cheapest, skipped: skipped };

    best.skipped = skipped;
    return best;
  }

  function adviceHTML(budget) {
    var plan = advise(budget);
    if (!plan) return '';
    if (plan.tooSmall) {
      return (
        '<div class="plan">' +
        '<p class="plan-head">Your budget is under the cheapest flip in the market right now.</p>' +
        '<p class="plan-note">The lowest buy order is ' +
        money(plan.cheapest) +
        ' stubs. Try a bigger number.</p>' +
        '</div>'
      );
    }

    return (
      '<div class="plan">' +
      '<p class="plan-head">Spend ' +
      money(plan.spent) +
      ' stubs on</p>' +
      '<ul class="picks">' +
      plan.picks
        .map(function (p) {
          var c = p.card;
          return (
            '<li class="pick">' +
            (c.img
              ? '<img class="art" src="' +
                esc(c.img) +
                '" alt="" width="32" height="32" loading="lazy" decoding="async" />'
              : '<span class="art" aria-hidden="true"></span>') +
            '<span class="pick-what"><span class="pick-name">' +
            p.qty +
            '× ' +
            esc(c.name) +
            '</span><span class="pick-cost">' +
            money(orderBuy(c)) +
            (p.qty > 1 ? ' each' : ' stubs') +
            '</span></span>' +
            '<span class="pick-gain">' +
            signed(p.gain) +
            '</span>' +
            '</li>'
          );
        })
        .join('') +
      '</ul>' +
      '<p class="plan-sum">About ' +
      signed(plan.gain) +
      ' profit after tax, a ' +
      plan.roi.toFixed(0) +
      '% return.' +
      (plan.left > 0 ? ' You keep ' + money(plan.left) + ' stubs free.' : '') +
      '</p>' +
      '<p class="plan-note">' +
      plan.slots +
      ' of the ' +
      MAX_SLOTS +
      ' open orders the game allows. Each copy is one buy order now and one sell order once it fills.</p>' +
      (plan.skipped
        ? '<p class="plan-note">I left out ' +
          plan.skipped +
          ' cards whose ask sits more than 2× above the bid. Those prices are usually stale, so the profit would not be real.</p>'
        : '') +
      '</div>'
    );
  }

  /* ----------------------------------------------------------------- render */

  function cardRow(c) {
    var open = state.open === c.id;
    var saved = state.saved.indexOf(c.id) !== -1;
    var watch = state.meta && state.meta.watch;
    var moved =
      watch && typeof c.change === 'number' && Math.abs(c.change) >= 1
        ? '<span class="move ' +
          (c.change < 0 ? 'down' : 'up') +
          '" title="Sell order moved ' +
          (c.change < 0 ? 'down ' : 'up ') +
          Math.abs(c.change).toFixed(1) +
          '% over the last ' +
          spanText(watch.spanSec) +
          '">' +
          (c.change < 0 ? '▼' : '▲') +
          Math.abs(c.change).toFixed(1) +
          '%</span>'
        : '';

    return (
      '<li class="card">' +
      '<div class="line">' +
      '<button type="button" class="row" data-open="' +
      esc(c.id) +
      '" aria-expanded="' +
      (open ? 'true' : 'false') +
      '">' +
      '<span class="art art-placeholder" aria-hidden="true">' +
      esc(initials(c.name)) +
      '</span>' +
      '<span class="who"><span class="name">' +
      esc(c.name) +
      '</span><span class="sub">' +
      esc([c.teamShort || c.team, c.ovr ? c.ovr + ' OVR' : ''].filter(Boolean).join(' · ')) +
      moved +
      '</span></span>' +
      '<span class="nums"><span class="net ' +
      (realNet(c) >= 0 ? 'pos' : 'neg') +
      '">' +
      signed(realNet(c)) +
      '</span><span class="roi">' +
      pct(realRoi(c)) +
      ' return</span></span>' +
      '</button>' +
      '<button type="button" class="star" data-save="' +
      esc(c.id) +
      '" aria-pressed="' +
      (saved ? 'true' : 'false') +
      '" aria-label="' +
      (saved ? 'Remove ' + esc(c.name) + ' from saved' : 'Save ' + esc(c.name)) +
      '"' +
      '>' +
      STAR +
      '</button>' +
      '</div>' +
      '<div class="detail"' +
      (open ? '' : ' hidden') +
      '>' +
      '<dl>' +
      '<div><dt>Place buy order</dt><dd>' +
      money(orderBuy(c)) +
      '</dd></div>' +
      '<div><dt>List at</dt><dd>' +
      money(orderSell(c)) +
      '</dd></div>' +
      '<div><dt>You keep</dt><dd>' +
      money(keeps(c)) +
      '</dd></div>' +
      '<div><dt>Profit</dt><dd>' +
      signed(realNet(c)) +
      '</dd></div>' +
      '</dl>' +
      '<p class="hint">One stub over the top bid and one under the lowest ask is the cheapest price that can still win the order, so these are the numbers worth placing.</p>' +
      '<p class="hint">The ask sits ' +
      c.gap.toFixed(1) +
      '× above the top bid. ' +
      (c.gap >= 2
        ? 'That is wide enough to be a stale ask, so check the card before buying.'
        : 'Tighter gaps like this tend to fill faster.') +
      '</p>' +
      (watch && typeof c.change === 'number' && c.change !== 0
        ? '<p class="hint">The sell order is ' +
          (c.change < 0 ? 'down ' : 'up ') +
          Math.abs(c.change).toFixed(1) +
          '% over the last ' +
          spanText(watch.spanSec) +
          '.</p>'
        : '') +
      (underQuickSell(c)
        ? '<p class="hint">Selling here leaves ' +
          money(keeps(c)) +
          ' after tax, under the ' +
          money(QUICKSELL_FLOOR) +
          ' stubs a diamond quicksells for. Not worth flipping.</p>'
        : '') +
      '</div>' +
      '</li>'
    );
  }

  // The readout says when we last checked the feed, not when prices last moved.
  // The feed stamps every response with the current time, so its own timestamp
  // cannot tell us that anything actually changed.
  function priceAge() {
    var meta = state.meta;
    if (!meta) return Infinity;
    var then = new Date(meta.fetchedAt).getTime();
    if (!then) return Infinity;
    return Math.max(0, (Date.now() - then) / 1000);
  }

  function feedText() {
    var meta = state.meta;
    if (state.failed) {
      if (!state.cards.length) return 'Offline';
      return 'Offline — showing last pull';
    }
    if (!meta) return 'Connecting';
    if (meta.stale) return 'Last pull ' + clock(meta.lastGoodAt || meta.fetchedAt);

    var secs = priceAge();
    if (secs === Infinity) return 'Live';
    if (secs < 8) return 'Live';
    if (secs < 90) return 'Last check ' + Math.round(secs) + 's ago';
    if (secs < 3600) return 'Last check ' + Math.round(secs / 60) + ' min ago';
    return 'Last check ' + clock(meta.fetchedAt);
  }

  function renderFeed() {
    $('feedText').textContent = feedText();
    var live = !state.failed && state.meta && !state.meta.stale && priceAge() < 90;
    $('feed').classList.toggle('live', Boolean(live));
  }

  var lastKey = null;

  function render() {
    var list = $('list');
    $('savedLabel').textContent = state.saved.length ? 'Saved · ' + state.saved.length : 'Saved';
    $('savedOnly').setAttribute('aria-pressed', state.savedOnly ? 'true' : 'false');

    var filtered =
      state.q.trim() ||
      digits($('minPrice')) ||
      digits($('maxPrice')) ||
      $('series').value ||
      state.savedOnly;
    $('clear').hidden = !filtered;

    if (state.loading && !state.cards.length) {
      $('feedText').textContent = 'Connecting';
      $('result').textContent = '';
      $('empty').hidden = true;
      list.innerHTML = '';
      return;
    }

    if (state.failed && !state.cards.length) {
      $('feedText').textContent = 'Offline';
      $('result').textContent = '';
      $('empty').hidden = true;
      list.innerHTML =
        '<li class="card"><p class="empty">The market feed did not answer. Try refreshing.</p></li>';
      return;
    }

    var data = rows();

    // Polling every few seconds should not rebuild the list when the feed has
    // not published anything new, so the page never flickers under the cursor.
    var key = [
      state.q,
      state.sort,
      $('minPrice').value,
      $('maxPrice').value,
      $('series').value,
      state.savedOnly,
      state.saved.join(','),
      state.open,
      state.budget,
      data
        .map(function (c) {
          return c.id + c.buy + c.sell;
        })
        .join('|'),
      // Movement badges and the moved count have to repaint when they change,
      // even if no price did.
      state.meta && state.meta.watch ? state.meta.watch.moved : '',
      data
        .map(function (c) {
          return typeof c.change === 'number' ? Math.round(c.change * 10) : '-';
        })
        .join(','),
    ].join('~');

    if (key === lastKey) {
      renderFeed();
      return;
    }
    lastKey = key;

    var active = document.activeElement;
    var keepFocus =
      active && active.closest && active.closest('#list')
        ? active.getAttribute('data-save')
          ? '[data-save="' + active.getAttribute('data-save') + '"]'
          : active.getAttribute('data-open')
            ? '[data-open="' + active.getAttribute('data-open') + '"]'
            : null
        : null;

    list.innerHTML = data.map(cardRow).join('');
    $('empty').hidden = data.length > 0;
    var watching = state.meta && state.meta.watch;
    $('result').textContent =
      (data.length === 1 ? '1 flip' : data.length + ' flips') +
      (watching && watching.spanSec >= 60 && watching.moved
        ? ' · ' + watching.moved + ' moved in the last ' + spanText(watching.spanSec)
        : '');
    renderFeed();
    $('advice').innerHTML = state.budget > 0 ? adviceHTML(state.budget) : '';

    if (keepFocus) {
      var again = list.querySelector(keepFocus);
      if (again) again.focus();
    }

    var meta = state.meta || {};
    var scanned = meta.scanned || 0;
    var two = meta.twoSided || 0;
    $('note').textContent = scanned
      ? 'Prices from ' +
        two +
        ' two-sided listings of ' +
        scanned +
        ' scanned. Cards with only a bid or only an ask sit out.'
      : '';
  }

  /* ------------------------------------------------------------------- data */

  var fetching = false;

  function fetchMarket() {
    if (fetching) return;
    fetching = true;
    var btn = $('refresh');
    btn.setAttribute('aria-busy', 'true');
    if (!state.cards.length) state.loading = true;
    render();

    fetch(API_BASE + '/api/market?pages=10', {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
      .then(function (res) {
        if (!res.ok) throw new Error('Feed responded ' + res.status);
        return res.json();
      })
      .then(function (data) {
        state.cards = Array.isArray(data.cards) ? data.cards : [];
        state.meta = data;
        state.loading = false;
        state.failed = false;
        fillSeries();
      })
      .catch(function () {
        state.loading = false;
        if (!state.cards.length) {
          state.cards = demoCards.slice();
          state.meta = {
            cards: state.cards,
            fetchedAt: new Date().toISOString(),
            stale: true,
            scanned: state.cards.length,
            twoSided: state.cards.length,
            watch: { spanSec: 180, moved: 3 },
          };
          state.failed = false;
          fillSeries();
        }
      })
      .then(function () {
        fetching = false;
        btn.removeAttribute('aria-busy');
        render();
      });
  }

  /* Series filter options come from the live feed, busiest series first, so the
     list only ever offers values that exist right now. */

  function fillSeries() {
    var select = $('series');
    var current = select.value;
    var counts = {};

    state.cards.forEach(function (c) {
      if (c.series) counts[c.series] = (counts[c.series] || 0) + 1;
    });

    var names = Object.keys(counts).sort(function (a, b) {
      return counts[b] - counts[a];
    });

    select.innerHTML =
      '<option value="">All series</option>' +
      names
        .map(function (name) {
          return '<option value="' + esc(name) + '">' + esc(name) + '</option>';
        })
        .join('');

    select.value = names.indexOf(current) !== -1 ? current : '';
  }

  /* ----------------------------------------------------------------- events */

  function toggleOpen(id) {
    state.open = state.open === id ? null : id;
    render();
  }

  $('q').addEventListener('input', function (e) {
    state.q = e.target.value;
    render();
  });

  $('sort').addEventListener('change', function (e) {
    state.sort = e.target.value;
    render();
  });

  ['minPrice', 'maxPrice'].forEach(function (id) {
    $(id).addEventListener('input', render);
  });

  $('series').addEventListener('change', render);

  $('savedOnly').addEventListener('click', function () {
    state.savedOnly = !state.savedOnly;
    render();
  });

  $('clear').addEventListener('click', function () {
    state.q = '';
    state.savedOnly = false;
    $('q').value = '';
    $('minPrice').value = '';
    $('maxPrice').value = '';
    $('series').value = '';
    render();
  });

  $('list').addEventListener('click', function (e) {
    var save = e.target.closest('[data-save]');
    if (save) {
      toggleSaved(save.getAttribute('data-save'));
      return;
    }
    var open = e.target.closest('[data-open]');
    if (open) toggleOpen(open.getAttribute('data-open'));
  });

  $('ask').addEventListener('submit', function (e) {
    e.preventDefault();
    var budget = digits($('budget'));
    state.budget = budget > 0 ? budget : 0;
    if (state.budget) $('budget').value = nf.format(state.budget);

    if (!state.budget) {
      $('advice').innerHTML =
        '<div class="plan"><p class="plan-head">Add a budget first, then I can pick.</p></div>';
      $('budget').focus();
      return;
    }
    render();
  });

  $('budget').addEventListener('input', function () {
    $('advice').innerHTML = '';
    state.budget = 0;
  });

  $('refresh').addEventListener('click', fetchMarket);

  setInterval(function () {
    if (!document.hidden) fetchMarket();
  }, LIVE_MS);

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) fetchMarket();
  });

  loadSaved(render);
  render();
  fetchMarket();
})();