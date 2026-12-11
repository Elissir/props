// Guarda la base de props en el repo privado de datos, como el roadmap: cada cambio es un commit
// hecho con el token de quien edita.
//
//   props/indice.json          { version, orden: [siglas de nivel] }
//   props/niveles/<ID>.json    un nivel con sus props, concepts y kits
//   props/img/<hash>.<ext>     imágenes; el nombre es el SHA-256 del contenido, así nunca cambian
//
// En memoria el visor trabaja igual que antes (APP_DATA con `src` listos para <img>): acá se
// traducen las rutas del repo a URLs blob: al cargar, y al revés al guardar. Las imágenes nuevas
// llegan como data: URLs y se suben en el mismo commit que el JSON que las usa.
//
// Para no pisar a otro que esté editando a la vez, cada guardado relee el repo y mezcla a tres
// bandas por elemento (nivel → prop / concept / kit → campo): lo que cambiaste vos gana sobre lo
// que no tocaste; si los dos cambiaron el mismo campo, queda lo tuyo.
//
// En localhost lee los datos de ./_datos/props/ y los "commits" quedan en memoria (window.__commits):
// sirve para probar sin token.
const Remoto = (() => {
  const OWNER = 'Elissir';
  const REPO = 'BBH-Roadmap';
  const RAMA = 'main';
  const CARPETA = 'props';
  const LS_TOKEN = 'bff-token'; // el mismo que el portal y el roadmap
  const API = 'https://api.github.com';
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  class Movido extends Error {} // la rama avanzó mientras armábamos el commit: hay que releer

  const token = () => localStorage.getItem(LS_TOKEN);

  function irAPared() {
    location.replace(`/?volver=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
  }

  // ---------------------------------------------------------------- utilidades

  const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const clonar = (x) => JSON.parse(JSON.stringify(x));

  function base64ABytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  const EXT = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' };
  const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));

  /** Aplica fn a cada `src` de imagen de un nivel (portada, fichas, imágenes de props, concepts). */
  function mapearImagenes(nivel, fn) {
    if (nivel.cover_image) nivel.cover_image = fn(nivel.cover_image);
    for (const k of Object.keys(nivel.sheets_images || {})) {
      if (nivel.sheets_images[k]) nivel.sheets_images[k] = fn(nivel.sheets_images[k]);
    }
    for (const p of nivel.props || []) for (const im of p.imagenes || []) if (im.src) im.src = fn(im.src);
    for (const c of nivel.concepts || []) if (c.src) c.src = fn(c.src);
  }

  function rutasUsadas(niveles) {
    const usadas = new Set();
    for (const n of niveles) mapearImagenes(clonar(n), (src) => { if (src.startsWith('img/')) usadas.add(src); return src; });
    return usadas;
  }

  // ---------------------------------------------------------------- caché de imágenes (IndexedDB)
  // Las imágenes no cambian nunca (el nombre es su hash): una vez bajadas, quedan en el navegador.

  let dbCache = null;
  function abrirCache() {
    dbCache ??= new Promise((resolve) => {
      const req = indexedDB.open('bff-props-imagenes', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('img');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null); // sin caché: se baja cada vez
    });
    return dbCache;
  }
  async function cacheLeer(ruta) {
    const db = await abrirCache();
    if (!db) return null;
    return new Promise((resolve) => {
      const req = db.transaction('img').objectStore('img').get(ruta);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }
  async function cacheGuardar(ruta, blob) {
    const db = await abrirCache();
    if (db) db.transaction('img', 'readwrite').objectStore('img').put(blob, ruta);
  }

  // ---------------------------------------------------------------- backend: GitHub

  async function api(ruta, { method = 'GET', body, accept } = {}) {
    const headers = {
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token()}`,
    };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(API + ruta, { method, headers, cache: 'no-store', body: body && JSON.stringify(body) });
    if (res.status === 401) {
      localStorage.removeItem(LS_TOKEN);
      irAPared();
      throw new Error('El token ya no es válido.');
    }
    if (!res.ok) {
      let mensaje = res.statusText;
      try { mensaje = (await res.json()).message || mensaje; } catch { /* sin cuerpo */ }
      const err = new Error(`GitHub ${res.status}: ${mensaje}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }
  const apiJson = async (ruta, opciones) => (await api(ruta, opciones)).json();

  const github = {
    /** Todo el estado actual: { head, version, orden, niveles: Map(id → nivel) }, en UNA consulta. */
    async leerTodo() {
      const query = `query($o:String!,$n:String!,$rama:String!,$idx:String!,$niv:String!){
        repository(owner:$o,name:$n){
          ref(qualifiedName:$rama){ target { oid } }
          indice: object(expression:$idx){ ... on Blob { text } }
          niveles: object(expression:$niv){ ... on Tree { entries { name object { ... on Blob { text } } } } }
        }
      }`;
      const res = await apiJson('/graphql', {
        method: 'POST',
        body: {
          query,
          variables: {
            o: OWNER, n: REPO, rama: `refs/heads/${RAMA}`,
            idx: `${RAMA}:${CARPETA}/indice.json`, niv: `${RAMA}:${CARPETA}/niveles`,
          },
        },
      });
      if (res.errors?.length) throw new Error(`GitHub: ${res.errors[0].message}`);
      const repo = res.data?.repository;
      if (!repo) throw new Error(`No se encontró ${OWNER}/${REPO}: ¿tu token tiene acceso?`);
      const indice = repo.indice?.text ? JSON.parse(repo.indice.text) : { version: 4, orden: [] };
      const niveles = new Map();
      for (const e of repo.niveles?.entries ?? []) {
        if (!e.name.endsWith('.json')) continue;
        try {
          const n = JSON.parse(e.object?.text ?? '');
          niveles.set(n.id, n);
        } catch (err) {
          console.error(`props/niveles/${e.name} no es JSON válido; se ignora.`, err);
        }
      }
      return { head: repo.ref.target.oid, version: indice.version ?? 4, orden: indice.orden ?? [], niveles };
    },

    async leerImagen(ruta) {
      const res = await api(`/repos/${OWNER}/${REPO}/contents/${CARPETA}/${ruta}?ref=${RAMA}`, {
        accept: 'application/vnd.github.raw',
      });
      const bytes = await res.arrayBuffer();
      return new Blob([bytes], { type: MIME[ruta.split('.').pop()] || 'application/octet-stream' });
    },

    /** Un solo commit con todos los cambios. Lanza Movido si la rama avanzó desde `head`. */
    async commit({ head, textos, binarios, borrar, mensaje }) {
      const git = `/repos/${OWNER}/${REPO}/git`;
      const padre = await apiJson(`${git}/commits/${head}`);
      const blobs = await Promise.all(binarios.map(async (b) => ({
        path: b.path,
        sha: (await apiJson(`${git}/blobs`, { method: 'POST', body: { content: b.base64, encoding: 'base64' } })).sha,
      })));
      const arbol = await apiJson(`${git}/trees`, {
        method: 'POST',
        body: {
          base_tree: padre.tree.sha,
          tree: [
            ...textos.map((t) => ({ path: `${CARPETA}/${t.path}`, mode: '100644', type: 'blob', content: t.texto })),
            ...blobs.map((b) => ({ path: `${CARPETA}/${b.path}`, mode: '100644', type: 'blob', sha: b.sha })),
            ...borrar.map((p) => ({ path: `${CARPETA}/${p}`, mode: '100644', type: 'blob', sha: null })),
          ],
        },
      });
      const nuevo = await apiJson(`${git}/commits`, {
        method: 'POST', body: { message: mensaje, tree: arbol.sha, parents: [head] },
      });
      try {
        await api(`${git}/refs/heads/${RAMA}`, { method: 'PATCH', body: { sha: nuevo.sha, force: false } });
      } catch (e) {
        if (e.status === 422) throw new Movido();
        throw e;
      }
      return nuevo.sha;
    },
  };

  // ---------------------------------------------------------------- backend: local (pruebas)

  const local = {
    memoria: null,
    async leerTodo() {
      if (!this.memoria) {
        const indice = await (await fetch('_datos/props/indice.json', { cache: 'no-store' })).json();
        const niveles = new Map();
        for (const id of indice.orden) {
          const r = await fetch(`_datos/props/niveles/${id}.json`, { cache: 'no-store' });
          if (r.ok) niveles.set(id, await r.json());
        }
        this.memoria = { head: 'local-0', version: indice.version, orden: indice.orden, niveles, imagenes: new Map() };
        window.__commits = [];
        window.__remoto = this.memoria; // para simular cambios de otro desde la consola
      }
      const m = this.memoria;
      return { head: m.head, version: m.version, orden: [...m.orden], niveles: new Map([...m.niveles].map(([k, v]) => [k, clonar(v)])) };
    },
    async leerImagen(ruta) {
      if (this.memoria?.imagenes.has(ruta)) return this.memoria.imagenes.get(ruta);
      const r = await fetch(`_datos/props/${ruta}`);
      if (!r.ok) throw new Error(`No se encontró ${ruta}`);
      return r.blob();
    },
    async commit({ head, textos, binarios, borrar, mensaje }) {
      const m = this.memoria;
      if (head !== m.head) throw new Movido();
      for (const t of textos) {
        const dato = JSON.parse(t.texto);
        if (t.path === 'indice.json') { m.orden = dato.orden; m.version = dato.version; } else m.niveles.set(dato.id, dato);
      }
      for (const p of borrar) m.niveles.delete(p.replace(/^niveles\/|\.json$/g, ''));
      for (const b of binarios) {
        m.imagenes.set(b.path, new Blob([base64ABytes(b.base64)], { type: MIME[b.path.split('.').pop()] }));
      }
      m.head = `local-${window.__commits.length + 1}`;
      window.__commits.push({ mensaje, textos: textos.map((t) => t.path), binarios: binarios.map((b) => b.path), borrar });
      console.info('[props] commit local:', mensaje, window.__commits.at(-1));
      return m.head;
    },
  };

  const backend = LOCAL ? local : github;

  // ---------------------------------------------------------------- imágenes: repo <-> memoria

  const urlDe = new Map();      // 'img/abc.webp' -> 'blob:…'
  const rutaDe = new Map();     // 'blob:…' -> 'img/abc.webp'
  const porSubir = new Map();   // 'img/abc.webp' -> base64 (imágenes nuevas aún no commiteadas)

  function registrar(ruta, blob) {
    const url = URL.createObjectURL(blob);
    urlDe.set(ruta, url);
    rutaDe.set(url, ruta);
  }

  /** Baja (o saca de la caché) todas las imágenes que falten. alAvanzar(hechas, total). */
  async function traerImagenes(rutas, alAvanzar) {
    const faltan = [...rutas].filter((r) => !urlDe.has(r));
    let hechas = 0;
    alAvanzar?.(0, faltan.length);
    const cola = [...faltan];
    const trabajador = async () => {
      for (let ruta; (ruta = cola.shift());) {
        try {
          let blob = await cacheLeer(ruta);
          if (!blob) {
            blob = await backend.leerImagen(ruta);
            cacheGuardar(ruta, blob);
          }
          registrar(ruta, blob);
        } catch (e) {
          console.error(`No se pudo cargar la imagen ${ruta}`, e);
        }
        alAvanzar?.(++hechas, faltan.length);
      }
    };
    await Promise.all(Array.from({ length: 6 }, trabajador));
  }

  /** Nivel del repo → nivel en memoria (rutas → URLs blob). */
  function aMemoria(nivel) {
    const n = clonar(nivel);
    mapearImagenes(n, (src) => urlDe.get(src) ?? src);
    return n;
  }

  /** Nivel en memoria → nivel como va al repo (URLs blob → rutas). */
  function aRepo(nivel) {
    const n = clonar(nivel);
    mapearImagenes(n, (src) => rutaDe.get(src) ?? src);
    return n;
  }

  /** Las imágenes nuevas (data: URLs) pasan a tener ruta y URL blob; quedan anotadas para subir. */
  async function adoptarImagenesNuevas(appData) {
    const nuevas = new Map(); // data: URL -> URL blob
    for (const n of appData.levels) mapearImagenes(n, (src) => { if (src.startsWith('data:')) nuevas.set(src, null); return src; });
    for (const dataUrl of nuevas.keys()) {
      const m = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
      if (!m) continue;
      const bytes = base64ABytes(m[2]);
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
      const ruta = `img/${hash}.${EXT[m[1]] || 'bin'}`;
      if (!urlDe.has(ruta)) {
        const blob = new Blob([bytes], { type: m[1] });
        registrar(ruta, blob);
        cacheGuardar(ruta, blob);
        porSubir.set(ruta, m[2]);
      }
      nuevas.set(dataUrl, urlDe.get(ruta));
    }
    if (nuevas.size) for (const n of appData.levels) mapearImagenes(n, (src) => nuevas.get(src) ?? src);
  }

  // ---------------------------------------------------------------- mezcla a tres bandas

  function mezclarValor(base, nuestro, suyo) {
    if (igual(nuestro, base)) return suyo;
    return nuestro; // lo cambiamos nosotros (o los dos): gana lo nuestro
  }

  function mezclarObjeto(base, nuestro, suyo, reglas = {}) {
    base ??= {}; nuestro ??= {}; suyo ??= {};
    if (igual(suyo, base)) return nuestro;
    if (igual(nuestro, base)) return suyo;
    const res = {};
    for (const k of new Set([...Object.keys(suyo), ...Object.keys(nuestro)])) {
      if (!(k in nuestro)) { if (!(k in base) || !igual(suyo[k], base[k])) res[k] = suyo[k]; continue; }
      if (!(k in suyo)) { if (!(k in base) || !igual(nuestro[k], base[k])) res[k] = nuestro[k]; continue; }
      res[k] = reglas[k] ? reglas[k](base[k], nuestro[k], suyo[k]) : mezclarValor(base[k], nuestro[k], suyo[k]);
    }
    return res;
  }

  /** Listas de elementos con clave (props por código, niveles por sigla…). */
  function mezclarLista(base, nuestro, suyo, clave, mezclarItem) {
    base ??= []; nuestro ??= []; suyo ??= [];
    if (igual(suyo, base)) return nuestro;
    if (igual(nuestro, base)) return suyo;
    const B = new Map(base.map((x) => [x[clave], x]));
    const N = new Map(nuestro.map((x) => [x[clave], x]));
    const S = new Map(suyo.map((x) => [x[clave], x]));
    const res = [];
    for (const s of suyo) {
      const k = s[clave];
      if (N.has(k)) res.push(B.has(k) ? mezclarItem(B.get(k), N.get(k), s) : N.get(k));
      else if (!B.has(k) || !igual(s, B.get(k))) res.push(s); // lo agregaron, o lo borramos pero ellos lo cambiaron
    }
    for (const n of nuestro) {
      const k = n[clave];
      if (S.has(k)) continue;
      if (!B.has(k) || !igual(n, B.get(k))) res.push(n); // lo agregamos, o lo borraron pero nosotros lo cambiamos
    }
    return res;
  }

  const mezclarPlano = (b, n, s) => mezclarObjeto(b, n, s);
  const mezclarNivel = (b, n, s) => mezclarObjeto(b, n, s, {
    props: (b2, n2, s2) => mezclarLista(b2, n2, s2, 'codigo', mezclarPlano),
    concepts: (b2, n2, s2) => mezclarLista(b2, n2, s2, 'id', mezclarPlano),
    kits: (b2, n2, s2) => mezclarLista(b2, n2, s2, 'id', mezclarPlano),
    sheets_images: mezclarPlano,
    zonas: mezclarPlano,
  });
  const mezclarNiveles = (b, n, s) => mezclarLista(b, n, s, 'id', mezclarNivel);

  // ---------------------------------------------------------------- estado de sincronización

  let base = null;          // niveles (formato repo) tal como están en el repo según lo último que vimos
  let ultimoHead = null;
  let version = 4;
  let mensajes = [];
  let temporizador = null;
  let enCurso = null;
  let otraVez = false;
  let datos = null;         // APP_DATA del visor

  const api_publica = {
    alCambiarEstado: null,  // (estado: 'pendiente'|'guardando'|'guardado'|'error', detalle?) => void
    alCambiarRemoto: null,  // () => void: llegaron cambios de otro, hay que redibujar
  };
  const avisar = (estado, detalle) => api_publica.alCambiarEstado?.(estado, detalle);

  function ordenados(remoto) {
    const vistos = new Set();
    const lista = [];
    for (const id of remoto.orden) if (remoto.niveles.has(id) && !vistos.has(id)) { vistos.add(id); lista.push(remoto.niveles.get(id)); }
    for (const [id, n] of remoto.niveles) if (!vistos.has(id)) lista.push(n); // archivo sin anotar en el índice
    return lista;
  }

  /** Reemplaza los niveles en memoria (mismo array, para que el visor siga apuntando a él). */
  async function aplicar(niveles) {
    await traerImagenes(rutasUsadas(niveles));
    datos.levels.splice(0, datos.levels.length, ...niveles.map(aMemoria));
  }

  async function sincronizar() {
    if (enCurso) { otraVez = true; return; }
    enCurso = (async () => {
      avisar('guardando');
      await adoptarImagenesNuevas(datos);
      const nuestro = datos.levels.map(aRepo);
      const lote = mensajes; mensajes = [];
      const textoMensaje = lote.filter(Boolean).length
        ? `Props: ${[...new Set(lote.filter(Boolean))].join(' · ')}`
        : 'Props: cambios';
      try {
        let mezcla;
        for (let intento = 0; ; intento++) {
          const remoto = await backend.leerTodo();
          const suyo = ordenados(remoto);
          mezcla = mezclarNiveles(base, nuestro, suyo);
          const S = new Map(suyo.map((n) => [n.id, n]));
          const textos = mezcla
            .filter((n) => !igual(n, S.get(n.id)))
            .map((n) => ({ path: `niveles/${n.id}.json`, texto: `${JSON.stringify(n, null, 2)}\n` }));
          const borrar = suyo.filter((n) => !mezcla.some((m) => m.id === n.id)).map((n) => `niveles/${n.id}.json`);
          const orden = mezcla.map((n) => n.id);
          if (!igual(orden, remoto.orden)) {
            textos.push({ path: 'indice.json', texto: `${JSON.stringify({ version: remoto.version ?? version, orden }, null, 2)}\n` });
          }
          const usadas = rutasUsadas(mezcla);
          const binarios = [...porSubir].filter(([ruta]) => usadas.has(ruta)).map(([path, b64]) => ({ path, base64: b64 }));
          if (!textos.length && !borrar.length) { ultimoHead = remoto.head; break; }
          try {
            ultimoHead = await backend.commit({ head: remoto.head, textos, binarios, borrar, mensaje: textoMensaje });
            for (const b of binarios) porSubir.delete(b.path);
            break;
          } catch (e) {
            if (e instanceof Movido && intento < 4) continue; // otro guardó justo: releer y volver a mezclar
            throw e;
          }
        }
        // Si llegó algo de otro, traerlo a memoria sin perder lo que se editó mientras guardábamos.
        const actual = datos.levels.map(aRepo);
        const nuevo = igual(actual, nuestro) ? mezcla : mezclarNiveles(nuestro, actual, mezcla);
        base = mezcla;
        if (!igual(nuevo, actual)) {
          await aplicar(nuevo);
          api_publica.alCambiarRemoto?.();
        }
        if (!igual(nuevo, mezcla)) otraVez = true; // quedan cambios hechos durante el guardado
        avisar(otraVez ? 'pendiente' : 'guardado');
      } catch (e) {
        mensajes = [...lote, ...mensajes]; // se reintenta con el próximo cambio o con "Reintentar"
        console.error(e);
        avisar('error', e.message || String(e));
      }
    })();
    await enCurso;
    enCurso = null;
    if (otraVez) { otraVez = false; sincronizar(); }
  }

  return Object.assign(api_publica, {
    local: LOCAL,
    haySesion: () => LOCAL || !!token(),
    irAPared,

    /** Carga todo del repo y devuelve el APP_DATA del visor. alAvanzar(hechas, total) mientras bajan imágenes. */
    async cargar(alAvanzar) {
      const remoto = await backend.leerTodo();
      const niveles = ordenados(remoto);
      await traerImagenes(rutasUsadas(niveles), alAvanzar);
      base = niveles;
      ultimoHead = remoto.head;
      version = remoto.version;
      datos = { version, updatedAt: Date.now(), levels: niveles.map(aMemoria) };
      return datos;
    },

    /** Anota un cambio; se guarda solo al rato (agrupa los cambios seguidos en un commit). */
    guardar(mensaje) {
      mensajes.push(mensaje);
      avisar('pendiente');
      clearTimeout(temporizador);
      temporizador = setTimeout(() => { temporizador = null; sincronizar(); }, 1200);
    },

    reintentar() {
      clearTimeout(temporizador);
      temporizador = null;
      sincronizar();
    },

    hayCambiosSinGuardar: () => !!temporizador || !!enCurso || mensajes.length > 0,

    /** Trae lo que otros hayan guardado (al volver a la pestaña). No hace nada si hay cambios propios pendientes. */
    async refrescar() {
      if (!datos || this.hayCambiosSinGuardar()) return;
      const remoto = await backend.leerTodo();
      if (remoto.head === ultimoHead || this.hayCambiosSinGuardar()) return;
      const suyo = ordenados(remoto);
      const actual = datos.levels.map(aRepo);
      if (!igual(actual, base)) return; // algo quedó sin guardar: lo resuelve el próximo guardado
      ultimoHead = remoto.head;
      base = suyo;
      if (!igual(suyo, actual)) {
        await aplicar(suyo);
        api_publica.alCambiarRemoto?.();
      }
    },
  });
})();
