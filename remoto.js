// Guarda la base de props en Supabase (el mismo proyecto que usa el portal para el login):
//
//   props_niveles    un nivel por fila (sin sus props)
//   props            un prop por fila (código único), con nivel_id y orden
//   props_concepts   concepts de cada nivel
//   props_kits       kits de cada nivel (clave: nivel_id + id)
//   Storage "props"  imágenes, en img/<hash>.<ext>; el nombre es el SHA-256 del contenido, así nunca cambian
//
// En memoria el visor trabaja igual que siempre (APP_DATA.levels con props/concepts/kits adentro y
// `src` listos para <img>): acá se traduce a filas al guardar, y de filas a niveles al cargar.
//
// Al guardar se compara contra lo último que se leyó y se mandan solo las columnas que cambiaron de
// cada fila. Así dos personas editando a la vez no se pisan salvo que toquen el mismo campo del
// mismo prop (ahí queda el último). Las imágenes nuevas llegan como data: URLs y se suben antes que
// las filas que las usan.
//
// En localhost no hay login: lee ./_datos/props/ (formato viejo de archivos) y "guarda" en memoria
// (window.__remoto tiene las filas, window.__escrituras lo que se mandó). Sirve para probar.
const Remoto = (() => {
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const BUCKET = 'props';

  // Columnas de cada tabla con su valor por defecto. Lo que el visor tenga fuera de esta lista no se guarda.
  const TABLAS = {
    niveles: {
      tabla: 'props_niveles', clave: ['id'],
      cols: {
        id: '', nombre: '', subtitulo: '', estado: '', accent: '#38bdf8', icon: '', cover_image: '',
        fuentes: '', alcance: '', zonas: {}, sheets_meta: [], sheets_images: {},
      },
    },
    props: {
      tabla: 'props', clave: ['codigo'],
      cols: {
        codigo: '', nombre: '', zona: '', zona_id: '', funcion: '', modularidad: '', estado_3d: '',
        estado_concept: '', kit: '', tags: [], sheets: [], sheet_refs: [], comentario_alan: '',
        comentario_camilo: '', imagenes: [],
      },
    },
    concepts: { tabla: 'props_concepts', clave: ['id'], cols: { id: '', titulo: '', tipo: '', notas: '', src: '' } },
    kits: { tabla: 'props_kits', clave: ['nivel_id', 'id'], cols: { id: '', titulo: '', descripcion: '', codigos: [] } },
  };
  const HIJOS = ['props', 'concepts', 'kits'];

  // ---------------------------------------------------------------- utilidades

  // Comparación que no depende del orden de las claves (la base devuelve los JSON con otro orden).
  const estable = (x) => (Array.isArray(x) ? x.map(estable)
    : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, estable(x[k])])) : x);
  const igual = (a, b) => JSON.stringify(estable(a)) === JSON.stringify(estable(b));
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

  // ---------------------------------------------------------------- niveles <-> filas

  const avisados = new Set();
  function fila(t, obj, extra) {
    const { cols } = TABLAS[t];
    for (const k of Object.keys(obj)) {
      if (!(k in cols) && !(t === 'niveles' && HIJOS.includes(k)) && !avisados.has(`${t}.${k}`)) {
        avisados.add(`${t}.${k}`);
        console.error(`[props] "${k}" (${TABLAS[t].tabla}) no tiene columna en la base: no se guarda.`);
      }
    }
    const r = {};
    for (const [c, def] of Object.entries(cols)) r[c] = obj[c] ?? clonar(def);
    return { ...r, ...extra };
  }

  const claveDe = (t, r) => TABLAS[t].clave.map((c) => r[c]).join('\u0000');
  const claveObj = (t, r) => Object.fromEntries(TABLAS[t].clave.map((c) => [c, r[c]]));

  /** Niveles (formato del visor, con rutas img/) → { niveles, props, concepts, kits }: Map(clave → fila). */
  function aFilas(niveles) {
    const res = { niveles: new Map(), props: new Map(), concepts: new Map(), kits: new Map() };
    niveles.forEach((n, orden) => {
      const f = fila('niveles', n, { orden });
      res.niveles.set(claveDe('niveles', f), f);
      for (const t of HIJOS) {
        (n[t] || []).forEach((h, i) => {
          const fh = fila(t, h, { nivel_id: n.id, orden: i });
          res[t].set(claveDe(t, fh), fh);
        });
      }
    });
    return res;
  }

  /** Filas como vienen de la base ({ niveles: [], props: [], … }) → niveles del visor, en orden. */
  function aNiveles(filas) {
    const solo = (t, r) => Object.fromEntries(Object.keys(TABLAS[t].cols).map((c) => [c, r[c] ?? clonar(TABLAS[t].cols[c])]));
    const porOrden = (a, b) => a.orden - b.orden;
    const hijos = {};
    for (const t of HIJOS) {
      hijos[t] = new Map();
      for (const r of [...filas[t]].sort(porOrden)) {
        if (!hijos[t].has(r.nivel_id)) hijos[t].set(r.nivel_id, []);
        hijos[t].get(r.nivel_id).push(solo(t, r));
      }
    }
    return [...filas.niveles].sort(porOrden).map((r) => ({
      ...solo('niveles', r),
      kits: hijos.kits.get(r.id) || [],
      props: hijos.props.get(r.id) || [],
      concepts: hijos.concepts.get(r.id) || [],
    }));
  }

  /** Forma canónica (todas las columnas, sin campos sueltos), para comparar sin falsos cambios. */
  function canon(niveles) {
    const f = aFilas(niveles);
    return aNiveles(Object.fromEntries(Object.entries(f).map(([t, m]) => [t, [...m.values()]])));
  }

  /** Qué hay que mandar a la base para pasar de `antes` a `despues` (ambos de aFilas). */
  function diferencias(antes, despues) {
    const ops = { borrar: [], insertar: [], actualizar: [] };
    const nivelesBorrados = new Set();
    for (const [k, f] of antes.niveles) if (!despues.niveles.has(k)) nivelesBorrados.add(f.id);
    for (const t of Object.keys(TABLAS)) {
      for (const [k, f] of antes[t]) {
        if (despues[t].has(k)) continue;
        if (t !== 'niveles' && nivelesBorrados.has(f.nivel_id)) continue; // se van solos con el nivel
        ops.borrar.push({ t, clave: claveObj(t, f) });
      }
      for (const [k, f] of despues[t]) {
        const viejo = antes[t].get(k);
        if (!viejo) { ops.insertar.push({ t, fila: f }); continue; }
        const cols = Object.fromEntries(Object.keys(f).filter((c) => !igual(f[c], viejo[c])).map((c) => [c, f[c]]));
        if (Object.keys(cols).length) ops.actualizar.push({ t, clave: claveObj(t, f), cols, fila: f });
      }
    }
    // Primero los hijos al borrar; primero los niveles al crear.
    ops.borrar.sort((a, b) => (a.t === 'niveles') - (b.t === 'niveles'));
    ops.insertar.sort((a, b) => (b.t === 'niveles') - (a.t === 'niveles'));
    return ops;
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

  // ---------------------------------------------------------------- backend: Supabase

  let sb = null; // cliente, de /sesion.js

  function fallo(que, error) {
    return new Error(`${que}: ${error.message || error.error || JSON.stringify(error)}`);
  }

  const supabase = {
    async leerTodo() {
      const leer = async (t) => {
        const cols = [...Object.keys(TABLAS[t].cols), ...(t === 'niveles' ? [] : ['nivel_id']), 'orden'];
        const filas = [];
        for (let desde = 0; ; desde += 1000) {
          const { data, error } = await sb.from(TABLAS[t].tabla).select(cols.join(','))
            .order(TABLAS[t].clave[0]).order(TABLAS[t].clave.at(-1)).range(desde, desde + 999);
          if (error) throw fallo(`Leyendo ${TABLAS[t].tabla}`, error);
          filas.push(...data);
          if (data.length < 1000) return filas;
        }
      };
      const [niveles, props, concepts, kits] = await Promise.all(Object.keys(TABLAS).map(leer));
      return { niveles, props, concepts, kits };
    },

    async leerImagen(ruta) {
      const { data, error } = await sb.storage.from(BUCKET).download(ruta);
      if (error) throw fallo(`Bajando ${ruta}`, error);
      return data;
    },

    async subirImagen(ruta, blob) {
      const { error } = await sb.storage.from(BUCKET).upload(ruta, blob, { contentType: blob.type, upsert: false });
      // Ya estaba (mismo nombre = mismo contenido): listo.
      if (error && !/exist|duplicate/i.test(`${error.message} ${error.error}`) && String(error.statusCode) !== '409') {
        throw fallo(`Subiendo ${ruta}`, error);
      }
    },

    async escribir(ops) {
      const conflicto = (t) => TABLAS[t].clave.join(',');
      for (const { t, clave } of ops.borrar) {
        const { error } = await sb.from(TABLAS[t].tabla).delete().match(clave);
        if (error) throw fallo(`Borrando de ${TABLAS[t].tabla}`, error);
      }
      for (const t of Object.keys(TABLAS)) {
        const filas = ops.insertar.filter((o) => o.t === t).map((o) => o.fila);
        if (!filas.length) continue;
        // upsert: si otro creó el mismo código justo ahora, queda lo nuestro.
        const { error } = await sb.from(TABLAS[t].tabla).upsert(filas, { onConflict: conflicto(t) });
        if (error) throw fallo(`Guardando en ${TABLAS[t].tabla}`, error);
      }
      for (const { t, clave, cols, fila: completa } of ops.actualizar) {
        const { data, error } = await sb.from(TABLAS[t].tabla).update(cols).match(clave).select(TABLAS[t].clave[0]);
        if (error) throw fallo(`Guardando en ${TABLAS[t].tabla}`, error);
        if (!data.length) {
          // Otro lo borró mientras lo editábamos: vuelve con lo nuestro.
          const r = await sb.from(TABLAS[t].tabla).upsert(completa, { onConflict: conflicto(t) });
          if (r.error) throw fallo(`Guardando en ${TABLAS[t].tabla}`, r.error);
        }
      }
    },
  };

  // ---------------------------------------------------------------- backend: local (pruebas)

  const local = {
    filas: null,
    imagenes: new Map(),
    async leerTodo() {
      if (!this.filas) {
        const indice = await (await fetch('_datos/props/indice.json', { cache: 'no-store' })).json();
        const niveles = [];
        for (const id of indice.orden) {
          const r = await fetch(`_datos/props/niveles/${id}.json`, { cache: 'no-store' });
          if (r.ok) niveles.push(await r.json());
        }
        const f = aFilas(niveles);
        this.filas = Object.fromEntries(Object.entries(f).map(([t, m]) => [t, [...m.values()]]));
        window.__remoto = this.filas; // para simular cambios de otro desde la consola
        window.__escrituras = [];
      }
      return clonar(this.filas);
    },
    async leerImagen(ruta) {
      if (this.imagenes.has(ruta)) return this.imagenes.get(ruta);
      const r = await fetch(`_datos/props/${ruta}`);
      if (!r.ok) throw new Error(`No se encontró ${ruta}`);
      return r.blob();
    },
    async subirImagen(ruta, blob) {
      this.imagenes.set(ruta, blob);
      window.__escrituras.push({ subir: ruta });
    },
    async escribir(ops) {
      const F = this.filas;
      const coincide = (t, r, clave) => Object.entries(clave).every(([c, v]) => r[c] === v);
      for (const { t, clave } of ops.borrar) {
        F[t] = F[t].filter((r) => !coincide(t, r, clave));
        if (t === 'niveles') for (const h of HIJOS) F[h] = F[h].filter((r) => r.nivel_id !== clave.id);
      }
      const upsert = (t, f) => {
        const i = F[t].findIndex((r) => coincide(t, r, claveObj(t, f)));
        if (i >= 0) F[t][i] = clonar(f); else F[t].push(clonar(f));
      };
      for (const { t, fila: f } of ops.insertar) upsert(t, f);
      for (const { t, clave, cols, fila: f } of ops.actualizar) {
        const r = F[t].find((x) => coincide(t, x, clave));
        if (r) Object.assign(r, clonar(cols)); else upsert(t, f);
      }
      window.__escrituras.push(clonar(ops));
      console.info('[props] guardado local:', ops);
    },
  };

  const backend = LOCAL ? local : supabase;

  // ---------------------------------------------------------------- imágenes: rutas <-> memoria

  const urlDe = new Map();      // 'img/abc.webp' -> 'blob:…'
  const rutaDe = new Map();     // 'blob:…' -> 'img/abc.webp'
  const porSubir = new Map();   // 'img/abc.webp' -> Blob (imágenes nuevas aún no subidas)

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

  /** Nivel guardado → nivel en memoria (rutas → URLs blob). */
  function aMemoria(nivel) {
    const n = clonar(nivel);
    mapearImagenes(n, (src) => urlDe.get(src) ?? src);
    return n;
  }

  /** Nivel en memoria → nivel como se guarda (URLs blob → rutas). */
  function aGuardado(nivel) {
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
        porSubir.set(ruta, blob);
      }
      nuevas.set(dataUrl, urlDe.get(ruta));
    }
    if (nuevas.size) for (const n of appData.levels) mapearImagenes(n, (src) => nuevas.get(src) ?? src);
  }

  // ---------------------------------------------------------------- mezcla a tres bandas
  // Solo para lo que se editó MIENTRAS se guardaba: se combina con lo que llegó de la base.

  function mezclarObjeto(base, nuestro, suyo, reglas = {}) {
    base ??= {}; nuestro ??= {}; suyo ??= {};
    if (igual(suyo, base)) return nuestro;
    if (igual(nuestro, base)) return suyo;
    const res = {};
    for (const k of new Set([...Object.keys(suyo), ...Object.keys(nuestro)])) {
      if (!(k in nuestro)) { if (!(k in base) || !igual(suyo[k], base[k])) res[k] = suyo[k]; continue; }
      if (!(k in suyo)) { if (!(k in base) || !igual(nuestro[k], base[k])) res[k] = nuestro[k]; continue; }
      if (reglas[k]) res[k] = reglas[k](base[k], nuestro[k], suyo[k]);
      else res[k] = igual(nuestro[k], base[k]) ? suyo[k] : nuestro[k];
    }
    return res;
  }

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
      else if (!B.has(k) || !igual(s, B.get(k))) res.push(s);
    }
    for (const n of nuestro) {
      const k = n[clave];
      if (S.has(k)) continue;
      if (!B.has(k) || !igual(n, B.get(k))) res.push(n);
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

  let base = null;          // niveles (formato guardado) tal como estaban en la base según lo último que vimos
  let temporizador = null;
  let enCurso = null;
  let otraVez = false;
  let pendiente = false;    // hubo cambios que todavía no se mandaron
  let datos = null;         // APP_DATA del visor

  const api_publica = {
    alCambiarEstado: null,  // (estado: 'pendiente'|'guardando'|'guardado'|'error', detalle?) => void
    alCambiarRemoto: null,  // () => void: llegaron cambios de otro, hay que redibujar
  };
  const avisar = (estado, detalle) => api_publica.alCambiarEstado?.(estado, detalle);

  /** Reemplaza los niveles en memoria (mismo array, para que el visor siga apuntando a él). */
  async function aplicar(niveles) {
    await traerImagenes(rutasUsadas(niveles));
    datos.levels.splice(0, datos.levels.length, ...niveles.map(aMemoria));
  }

  async function sincronizar() {
    if (enCurso) { otraVez = true; return; }
    enCurso = (async () => {
      avisar('guardando');
      pendiente = false;
      try {
        await adoptarImagenesNuevas(datos);
        const nuestro = canon(datos.levels.map(aGuardado));
        const ops = diferencias(aFilas(base), aFilas(nuestro));
        const usadas = rutasUsadas(nuestro);
        for (const [ruta, blob] of porSubir) {
          if (!usadas.has(ruta)) continue;
          await backend.subirImagen(ruta, blob);
          porSubir.delete(ruta);
        }
        await backend.escribir(ops);

        // Releer: trae lo que hayan guardado otros, sin perder lo que se editó mientras tanto.
        const remoto = aNiveles(await backend.leerTodo());
        const actual = canon(datos.levels.map(aGuardado));
        const nuevo = igual(actual, nuestro) ? remoto : mezclarNiveles(nuestro, actual, remoto);
        base = remoto;
        if (!igual(nuevo, actual)) {
          await aplicar(nuevo);
          api_publica.alCambiarRemoto?.();
        }
        if (!igual(nuevo, remoto)) otraVez = true; // quedan cambios hechos durante el guardado
        avisar(otraVez ? 'pendiente' : 'guardado');
      } catch (e) {
        pendiente = true; // se reintenta con el próximo cambio o con "Reintentar"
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

    /** Exige sesión (si no, manda a la pared del portal), carga todo y devuelve el APP_DATA del visor. */
    async cargar(alAvanzar) {
      if (!LOCAL) {
        const sesion = await import('/sesion.js');
        api_publica.email = (await sesion.exigirSesion()).email;
        sb = sesion.supabase;
      }
      const niveles = aNiveles(await backend.leerTodo());
      await traerImagenes(rutasUsadas(niveles), alAvanzar);
      base = niveles;
      datos = { version: 5, updatedAt: Date.now(), levels: niveles.map(aMemoria) };
      return datos;
    },

    /** Anota un cambio; se guarda solo al rato (agrupa los cambios seguidos). */
    guardar() {
      pendiente = true;
      avisar('pendiente');
      clearTimeout(temporizador);
      temporizador = setTimeout(() => { temporizador = null; sincronizar(); }, 1200);
    },

    reintentar() {
      clearTimeout(temporizador);
      temporizador = null;
      sincronizar();
    },

    hayCambiosSinGuardar: () => !!temporizador || !!enCurso || pendiente,

    /** Trae lo que otros hayan guardado (al volver a la pestaña). No hace nada si hay cambios propios pendientes. */
    async refrescar() {
      if (!datos || this.hayCambiosSinGuardar()) return;
      const remoto = aNiveles(await backend.leerTodo());
      if (this.hayCambiosSinGuardar()) return;
      const actual = canon(datos.levels.map(aGuardado));
      if (!igual(actual, base)) return; // algo quedó sin guardar: lo resuelve el próximo guardado
      base = remoto;
      if (!igual(remoto, actual)) {
        await aplicar(remoto);
        api_publica.alCambiarRemoto?.();
      }
    },
  });
})();
