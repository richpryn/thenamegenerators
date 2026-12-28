/**
 * Recipe Engine
 * ------------------------------------------------------------------
 * One small, generic engine that builds names by FOLLOWING the recipe
 * declared in each generator's own JSON file (content/generators/*.json).
 * It knows nothing about elves or vampires: those rules live in the data.
 *
 * Paths
 *   A path points at a name list inside the generator's `data`, using dots:
 *   "male.tolkien". `{filter}` is replaced with the chosen filter value, so
 *   "{gender}.{origin}" becomes "male.tolkien".
 *   If a path stops at a group of lists, the engine draws from every list
 *   inside it combined. "*" means every list in the generator.
 *
 * Recipes
 *   pick      One name from one list.
 *             { "recipe": "pick", "from": "{gender}.{origin}" }
 *   combine   One item from each part, joined.
 *             { "recipe": "combine", "parts": ["{gender}", "surnames"], "join": " " }
 *             "join": "auto" adds a space unless the next part starts lowercase
 *             (Night + shade = Nightshade, Agent + Kane = Agent Kane).
 *   template  Fill a pattern. [path] draws from a list, {filter} inserts a
 *             filter or text-box value. Give an array to pick a pattern at random.
 *             { "recipe": "template", "template": "The [baseNames] Shield" }
 *   switch    Use a different recipe depending on one filter.
 *             { "recipe": "switch", "on": "format", "cases": { "full_name": {...} },
 *               "default": {...} }   <- optional, for any option not in cases
 *
 * Optional extras on any recipe
 *   slots     Fill placeholders inside the drawn names themselves:
 *             { "slots": { "Name": "prefixes" } } turns "Guild of [Name]"
 *             into "Guild of Ironhold".
 *   "fixArticles": true on the generator makes each "a"/"an" agree with the
 *   word after it ("a [woods] wand" with "oak" gives "an oak wand").
 *   "lowercase": true on the generator lowers every name (social handles).
 *   "capitalise": true on the generator starts every name with a capital
 *   ("the River Dunmarrow" in a sentence, "The River Dunmarrow" in the list).
 *   "maxLength" on the generator drops any name longer than that (usernames).
 *   "banSubstrings" on the generator (a list) drops any name whose letters,
 *   lowercased and joined, contain one of them: it screens words typed into
 *   a text box once they're joined to the lists ("Get" + "water").
 *   "startsWith": "letter" on the generator names a filter (options "any",
 *   "a" to "z") that keeps only names starting with that letter, ignoring
 *   "The" and titles such as Sir, Lady or Captain.
 *   The build adds "letterSets": for each combination of the other filters,
 *   the letters with enough different names, so the letter list adapts.
 *   "noEcho": true on the generator skips names that repeat themselves:
 *   two words that start alike (Jingle Jinglebottom) or a doubled
 *   word part (Moonmoon).
 *   A text filter with "firstName": true uses just the first word, capitalised.
 *   A text filter with "linkVowel": "o" also gives "{key}Stem", the name
 *   ready to join to a word part: Rich -> Richo (Richosaurus), Emma -> Emma,
 *   and "{key}StemLow" for the middle of a word (Megarichosaurus).
 *   A text filter with "initial": true also gives "{key}Initial", its first
 *   letter (Taylor -> T, or t with "lowercase": true), for email-style names.
 *   List items may use {filter} values too: "{nameStem}raptor".
 *   A text filter with "username": true is cleaned to letters, numbers and
 *   underscores (each word capitalised, at most 12 characters, or the
 *   filter's "maxChars") before use; "startLetter": true drops leading digits,
 *   "noUnderscore": true drops underscores, "lowercase": true lowers it all.
 *   distinct  Stop names in one batch from looking alike. Each rule compares
 *             the "first" word or the "rest" of the name, optionally only its
 *             first `length` letters, and `alike` lists starts that count as
 *             the same sound.
 *
 * Every list is drawn without repeats: a shuffled copy per list, reshuffled
 * only when it runs out.
 */
(function (global) {
  'use strict';

  function shuffle(arr, random) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // True if the name's letters, joined and lowercased, contain a banned piece.
  function banned(name, list) {
    const flat = String(name).toLowerCase().replace(/[^a-z]/g, '');
    return list.some((b) => flat.includes(b));
  }

  // "{gender}.firstNames" + {gender: "male"} -> "male.firstNames"
  function interpolate(path, values) {
    return path.replace(/\{(\w+)\}/g, (_, name) => (values[name] == null ? '' : values[name]));
  }

  // Every list inside a node, flattened into one.
  function allLists(node) {
    if (Array.isArray(node)) return node;
    if (node && typeof node === 'object') {
      return Object.values(node).reduce((acc, child) => acc.concat(allLists(child)), []);
    }
    return [];
  }

  // Walk "a.b.c" into data. A missing step stops the walk where it is, so
  // the caller draws from everything under the last node that did exist.
  function resolveList(data, path) {
    let node = data;
    for (const key of path.split('.').filter(Boolean)) {
      if (!node || typeof node !== 'object' || Array.isArray(node) || !(key in node)) break;
      node = node[key];
    }
    return allLists(node);
  }

  // Keys used by a `distinct` rule to decide whether two names look alike.
  function similarityKeys(name, rules) {
    const words = String(name).trim().split(/\s+/);
    const keys = [];
    rules.forEach((rule, i) => {
      let part = rule.part === 'rest' ? words.slice(1).join(' ') : words[0] || '';
      part = part.toLowerCase();
      if (!part) return;
      if (rule.length) {
        if (part.length >= rule.length) keys.push(`${i}:${part.slice(0, rule.length)}`);
      } else {
        keys.push(`${i}:${part}`);
      }
      (rule.alike || []).forEach((group, g) => {
        if (group.some((start) => part.startsWith(start))) keys.push(`${i}:alike${g}`);
      });
    });
    return keys;
  }

  // Ship-name style blends of two names ("Romeo" + "Juliet" -> Romiet, Juleo):
  // the start of one name joined to the end of the other. A join must swap
  // between vowel and consonant (Ro|liet, not Ro|iet or Sam|lex), both halves
  // keep a vowel, and results that repeat either name or triple a letter are
  // dropped. The best ten, closest to the names' average length, are
  // kept; very short names also get simply joined (Bo + Li -> Boli).
  const VOWEL = /[aeiouyàáâäæèéêëìíîïòóôöøùúûüÿ]/i;
  function blends(a, b, max = 10) {
    const lower = [a.toLowerCase(), b.toLowerCase()];
    const target = (a.length + b.length) / 2;
    const found = new Map(); // word -> score (lower is better)
    const add = (word, score) => {
      const w = word.toLowerCase();
      if (w.length < 3 || lower.includes(w) || /(.)\1\1/.test(w)) return;
      const nice = w.charAt(0).toUpperCase() + w.slice(1);
      if (!found.has(nice) || found.get(nice) > score) found.set(nice, score);
    };
    const tryJoin = (first, second) => {
      for (let i = 2; i <= first.length; i++) {
        for (let j = 1; j < second.length - 1; j++) {
          const left = first.slice(0, i);
          const right = second.slice(j);
          if (!VOWEL.test(left) || !VOWEL.test(right)) continue;
          if (VOWEL.test(left.slice(-1)) === VOWEL.test(right.charAt(0))) continue;
          add(left + right, Math.abs(left.length + right.length - target));
        }
      }
    };
    tryJoin(a, b);
    tryJoin(b, a);
    if (a.length + b.length <= 7) {
      add(a + b, 3);
      add(b + a, 3);
    }
    return [...found.entries()].sort((x, y) => x[1] - y[1]).slice(0, max).map(([w]) => w);
  }

  // options.random: a replacement for Math.random (the build passes a seeded
  // one so example names stay the same between builds).
  function createGenerator(config, options = {}) {
    const random = options.random || Math.random;
    const pools = new Map(); // resolved list path -> { shuffled, index }
    const prov = provenanceIndex(config);
    let draws = null; // the kinds of the lists drawn for the name being built
    const kinds = new Map(); // name -> its provenance kind, for names this generator made

    function drawFrom(path) {
      let pool = pools.get(path);
      if (!pool || pool.index >= pool.shuffled.length) {
        const list = resolveList(config.data, path);
        if (list.length === 0) {
          throw new Error(`No names found at "${path}" for ${config.slug}`);
        }
        pool = { shuffled: shuffle(list, random), index: 0 };
        pools.set(path, pool);
      }
      const item = String(pool.shuffled[pool.index++]).trim();
      if (prov && draws) draws.push(prov.kindOf(path, item));
      return item;
    }

    function fillSlots(text, recipe, values) {
      if (!recipe.slots) return text;
      return text.replace(/\[(\w+)\]/g, (match, slot) =>
        recipe.slots[slot] ? drawFrom(interpolate(recipe.slots[slot], values)) : match
      );
    }

    // A drawn item may name a filter value: "{nameStem}saurus" becomes
    // "Richosaurus". One pass over our own list text, so typed text is never
    // read as a token.
    function draw(path, recipe, values) {
      return fillSlots(drawFrom(interpolate(path, values)), recipe, values)
        .replace(/\{(\w+)\}/g, (match, key) => (values[key] == null ? match : String(values[key])));
    }

    function buildOne(recipe, values) {
      switch (recipe.recipe) {
        case 'pick':
          return draw(recipe.from, recipe, values);

        case 'combine': {
          const parts = recipe.parts.map((part) => draw(part, recipe, values));
          if (recipe.join !== 'auto') return parts.join(recipe.join == null ? ' ' : recipe.join);
          return parts.reduce((out, part) =>
            /^[a-z]/.test(part) ? out + part : out + ' ' + part
          );
        }

        case 'template': {
          const templates = [].concat(recipe.template);
          const template = templates[Math.floor(random() * templates.length)];
          // One pass, so text typed by the visitor is never read as a token.
          return template.replace(/\[([^\]]+)\]|\{(\w+)\}/g, (_, path, value) =>
            path ? draw(path, recipe, values) : (values[value] == null ? '' : String(values[value]))
          );
        }

        case 'blend': {
          // First word of each text box, letters only
          const [a, b] = recipe.inputs.map((key) =>
            String(values[key] || '').trim().split(/\s+/)[0].replace(/[^\p{L}'-]/gu, ''));
          if (!a || !b) return a || b || '';
          const key = `blend:${a.toLowerCase()}|${b.toLowerCase()}`;
          let pool = pools.get(key);
          if (!pool || pool.index >= pool.shuffled.length) {
            const list = blends(a, b);
            if (!list.length) return `${a} & ${b}`;
            pool = { shuffled: shuffle(list, random), index: 0 };
            pools.set(key, pool);
          }
          return pool.shuffled[pool.index++];
        }

        case 'switch': {
          const choice = recipe.cases[values[recipe.on]] || recipe.default;
          if (!choice) throw new Error(`No recipe for ${recipe.on}="${values[recipe.on]}" in ${config.slug}`);
          return buildOne(choice, values);
        }

        default:
          throw new Error(`Unknown recipe "${recipe.recipe}" for ${config.slug}`);
      }
    }

    // Fill in defaults for anything the page didn't send.
    function withDefaults(values) {
      const out = {};
      for (const [key, filter] of Object.entries(config.filters || {})) {
        const given = values[key] == null ? '' : String(values[key]).trim();
        if (given) out[key] = given;
        else if (filter.type === 'text') out[key] = filter.default || '';
        else out[key] = filter.options[0];
        if (filter.type === 'text' && filter.username) out[key] = usernamePart(out[key], filter) || usernamePart(filter.default || '', filter);
        if (filter.type === 'text' && filter.firstName) out[key] = firstNamePart(out[key]) || firstNamePart(filter.default || '');
        if (filter.type === 'text' && filter.linkVowel) {
          out[key + 'Stem'] = stemPart(out[key], filter.linkVowel) || stemPart(filter.default || '', filter.linkVowel);
          out[key + 'StemLow'] = out[key + 'Stem'].toLowerCase();
        }
        if (filter.type === 'text' && filter.initial) out[key + 'Initial'] = out[key].charAt(0);
      }
      return out;
    }

    // "  sam smith" -> "Sam": the first word, letters (any alphabet), hyphens
    // and apostrophes only, capitalised.
    function firstNamePart(text) {
      const w = (String(text).trim().split(/\s+/)[0] || '').replace(/[^\p{L}'-]/gu, '').slice(0, 20);
      return w ? w.charAt(0).toUpperCase() + w.slice(1) : '';
    }

    // "Rich" -> "Richo", "Emma" -> "Emma": ready to join to a word part such
    // as "saurus", with the link vowel added only after a consonant.
    function stemPart(text, vowel) {
      const w = String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z]/g, '').slice(0, 16);
      if (!w) return '';
      const stem = w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
      return /[aeiouy]$/i.test(stem) ? stem : stem + vowel;
    }

    // "rich pryn!" -> "RichPryn": letters, numbers and underscores only, as
    // game usernames allow, with each word capitalised. The filter's
    // "maxChars" (default 12) caps the length; "startLetter": true drops
    // leading digits and underscores, for platforms whose IDs start with a letter.
    function usernamePart(text, filter = {}) {
      let w = String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/)
        .map((p) => p.replace(/[^A-Za-z0-9_]/g, ''))
        .filter(Boolean)
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
        .join('');
      if (filter.noUnderscore) w = w.replace(/_/g, '');
      if (filter.startLetter) w = w.replace(/^[^A-Za-z]+/, '');
      w = w.slice(0, filter.maxChars || 12);
      if (filter.lowercase) return w.toLowerCase();
      return w.charAt(0).toUpperCase() + w.slice(1);
    }

    function pathExists(path) {
      if (path === '*') return true;
      let node = config.data;
      for (const key of path.split('.').filter(Boolean)) {
        if (!node || typeof node !== 'object' || Array.isArray(node) || !(key in node)) return false;
        node = node[key];
      }
      return allLists(node).length > 0;
    }

    // Could this recipe find every list it needs? Values left empty drop out
    // of the path; a switch whose filter isn't chosen yet is fine if any case is.
    function canBuild(recipe, values) {
      if (recipe.recipe === 'switch') {
        const chosen = values[recipe.on];
        const choice = recipe.cases[chosen] || (chosen ? recipe.default : null);
        if (choice) return canBuild(choice, values);
        if (chosen) return false; // chosen, but this recipe has nothing for it
        return Object.values(recipe.cases).concat(recipe.default || []).some((c) => canBuild(c, values));
      }
      if (recipe.recipe === 'blend') return true; // works on whatever is typed
      let paths = [];
      if (recipe.recipe === 'pick') paths = [recipe.from];
      if (recipe.recipe === 'combine') paths = recipe.parts;
      if (recipe.recipe === 'template') {
        [].concat(recipe.template).forEach((t) => t.replace(/\[([^\]]+)\]/g, (_, p) => paths.push(p)));
      }
      paths = paths.concat(Object.values(recipe.slots || {}));
      return paths.every((p) => pathCanExist(p, values));
    }

    // A path can use a dropdown that comes later on the page and isn't chosen
    // yet (e.g. "names.{sound}.{kind}" while checking kind): it's fine if any
    // of that dropdown's options would complete it.
    function pathCanExist(path, values) {
      const match = path.match(/\{(\w+)\}/g) || [];
      const open = match.map((m) => m.slice(1, -1)).find((name) => {
        const filter = (config.filters || {})[name];
        return values[name] == null && filter && filter.type !== 'text' && Array.isArray(filter.options);
      });
      if (!open) return pathExists(interpolate(path, values));
      return config.filters[open].options.some((opt) => pathCanExist(path, { ...values, [open]: opt }));
    }

    return {
      /**
       * Which options of a dropdown make sense, given the choices in the
       * dropdowns before it (e.g. which dragon types exist for "neutral").
       */
      availableOptions(filterKey, values = {}) {
        const keys = Object.keys(config.filters || {});
        const earlier = {};
        for (const k of keys) {
          if (k === filterKey) break;
          if (values[k] != null) earlier[k] = values[k];
        }
        if (filterKey === config.startsWith && config.letterSets) {
          const key = Object.keys(config.filters).filter((k) => k !== filterKey && config.filters[k].type !== 'text')
            .map((k) => earlier[k]).join('|');
          const letters = config.letterSets[key];
          if (letters != null) return config.filters[filterKey].options.filter((opt) => opt === 'any' || letters.includes(opt));
        }
        return config.filters[filterKey].options.filter((opt) =>
          canBuild(config, { ...earlier, [filterKey]: opt })
        );
      },

      /**
       * Where a name this generator just made comes from: "recorded",
       * "derived", "canon" or "invented", or null when unknown.
       */
      provenanceOf(name) {
        return kinds.get(name) || null;
      },

      generate(values = {}, count = 10) {
        const filled = withDefaults(values);
        const rules = config.distinct || [];
        const out = [];
        const used = new Set();
        let attempts = 0;
        const letter = config.startsWith && filled[config.startsWith] !== 'any' ? filled[config.startsWith] : '';
        // A letter keeps roughly one name in twenty, so look harder.
        const maxAttempts = count * (letter ? 400 : 20);
        const seen = new Set();
        while (out.length < count) {
          draws = prov ? [] : null;
          const built = buildOne(config, filled);
          let name = config.fixArticles && built ? fixArticles(built) : built;
          if (config.capitalise && name) name = name.charAt(0).toUpperCase() + name.slice(1);
          if (config.lowercase && name) name = name.toLowerCase();
          const keys = rules.length ? similarityKeys(name, rules) : [];
          attempts++;
          // Never the same name twice in a batch: if the choices only allow a
          // few (two short names to blend, say), return fewer instead.
          if (!name || seen.has(name) || (config.maxLength && name.length > config.maxLength) ||
              (config.noEcho && echoes(name)) || (letter && initialOf(name) !== letter) ||
              (config.banSubstrings && banned(name, config.banSubstrings))) {
            if (attempts >= maxAttempts) break;
            continue;
          }
          // Give up on looking different rather than return too few names.
          if (keys.some((k) => used.has(k)) && attempts < maxAttempts) continue;
          keys.forEach((k) => used.add(k));
          seen.add(name);
          out.push(name);
          if (prov) kinds.set(name, combineKinds(draws));
        }
        return out;
      },
    };
  }

  /*
   * Provenance: "provenance": { "lists": { "first": "recorded", "patronym": "derived" } }
   * on a generator says what kind of names each list (or group of lists, by
   * path prefix) holds. A name drawn whole from one list takes that list's
   * kind; a name joined from several lists is "derived" (real parts), unless
   * a part is invented or canon. Lists not covered leave the name unlabelled.
   */
  const KIND_ORDER = ['recorded', 'derived', 'canon', 'invented'];
  function provenanceIndex(config) {
    const map = config.provenance && config.provenance.lists;
    if (!map) return null;
    const prefixes = Object.keys(map).sort((a, b) => b.length - a.length);
    const kindForLeaf = (leaf) => {
      const hit = prefixes.find((p) => p === '*' || leaf === p || leaf.startsWith(p + '.'));
      return hit ? map[hit] : null;
    };
    const leaves = [];
    (function walk(node, path) {
      if (Array.isArray(node)) { leaves.push({ path, kind: kindForLeaf(path), items: new Set(node.map((x) => String(x).trim())) }); return; }
      if (node && typeof node === 'object') Object.keys(node).forEach((k) => walk(node[k], path ? path + '.' + k : k));
    })(config.data, '');
    return {
      kindOf(path, item) {
        const under = leaves.filter((l) => path === '*' || l.path === path || l.path.startsWith(path + '.'));
        const holding = under.filter((l) => l.items.has(item));
        const found = new Set((holding.length ? holding : under).map((l) => l.kind));
        const kind = found.size === 1 ? [...found][0] : null;
        // Lists of ready-made double-barrelled names ("Bonville-Knollys"): two real parts, newly joined.
        if (kind === 'recorded' && config.provenance.hyphenated && /\p{Lu}[^\s-]*-\p{Lu}/u.test(item)) return config.provenance.hyphenated;
        return kind;
      },
    };
  }
  /** The badge for a kind: { label, title }. "canon" names its source ("From Tolkien"). */
  function provenanceLabel(kind, config) {
    const p = (config && config.provenance) || {};
    const own = (p.labels || {})[kind];
    const base = {
      recorded: ['Real name', 'A real name, found in historical records or in real use.'],
      derived: ['Real parts', 'A new combination of real names or name parts, made by this generator.'],
      canon: [`From ${p.canon || 'fiction'}`, `A name from ${p.canonWork || p.canon || 'a published story'}: pick another if you want an original name.`],
      invented: ['Invented', 'Made up for this site in the style of real names; it may match a real name by chance.'],
    }[kind];
    if (!base) return null;
    return { label: own || base[0], title: base[1] };
  }
  function combineKinds(list) {
    if (!list || !list.length || list.some((k) => !k)) return null;
    if (list.length === 1) return list[0];
    if (list.includes('invented')) return 'invented';
    if (list.includes('canon')) return 'canon';
    return 'derived';
  }

  // Neighbouring words sharing their first four letters, or a word made of a
  // doubled part: "Jingle Jinglebottom", "Starling Starfrost", "Moonmoon".
  // "a oak wand" -> "an oak wand", "an unicorn" -> "a unicorn": by the sound
  // of the next word, not just its first letter.
  function fixArticles(text) {
    return text.replace(/\b(a|an|A|An) (?=([A-Za-z]+))/g, (m, art, next) => {
      const w = next.toLowerCase();
      const vowelSound = (/^[aeiou]/.test(w) && !/^(uni|use|usu|uti|ure|eu|ewe|one|once)/.test(w)) || /^(hour|honest|honou|heir)/.test(w);
      const fixed = vowelSound ? 'an' : 'a';
      return (art[0] === 'A' ? fixed[0].toUpperCase() + fixed.slice(1) : fixed) + ' ';
    });
  }

  function echoes(name) {
    // A life story ("Ashkit → Ashpaw → Ashfall") repeats on purpose.
    if (name.includes('→')) return false;
    const words = name.toLowerCase().split(/[\s-]+/).map((w) => w.replace(/[^a-z]/g, '')).filter(Boolean);
    // Any earlier word, not just the one before: "Meadow the Meadow-Keeper".
    return words.some((w, i) => /^([a-z]{3,})\1/.test(w) ||
      words.slice(0, i).some((v) => v.length >= 4 && w.slice(0, 4) === v.slice(0, 4)));
  }

  // The letter a name is filed under: skip "The", titles and punctuation,
  // and ignore accents ("Éowyn" starts with E).
  const TITLE_WORDS = new Set(('the a an sir lady lord dame captain doctor dr professor little big old young uncle auntie aunt ' +
    'mr mrs miss madame master mistress brother sister mother father saint st king queen prince princess count countess ' +
    'baron baroness duke duchess earl elder great-aunt granny gammer baby commander admiral general mayor chief ' +
    'grand high supreme governor emperor empress archon overlord consul tribune senator').split(' '));
  // The word a name is filed under (skipping "The" and titles).
  function keyWordOf(name) {
    const words = String(name).split(/\s+/);
    let i = 0;
    while (i < words.length - 1 && TITLE_WORDS.has(words[i].toLowerCase().replace(/[^a-z-]/g, ''))) i++;
    return words[i].normalize('NFD').replace(/[^A-Za-z']/g, '').replace(/^'+/, '');
  }
  function initialOf(name) {
    return keyWordOf(name).replace(/[^A-Za-z]/g, '').charAt(0).toLowerCase();
  }

  const RecipeEngine = { createGenerator, resolveList, blends, initialOf, keyWordOf, KIND_ORDER, provenanceLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = RecipeEngine;
  else global.RecipeEngine = RecipeEngine;
})(typeof window !== 'undefined' ? window : this);
