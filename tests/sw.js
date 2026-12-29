/*
 * tests/sw.js — Comprobaciones del service worker. Se lanzan así:
 *
 *     node tests/sw.js
 *
 * (Desde la carpeta del proyecto, no desde dentro de tests/.)
 *
 * Por qué existe este fichero: el almacén de caché lo COMPARTEN todas las
 * aplicaciones de un mismo dominio. En jaquintano.github.io conviven Teseo,
 * Poules, Pesas, ReaccionEnCadena... y hasta la versión 77 Teseo borraba al
 * activarse "todas las cachés que no fueran la suya", dejando a las vecinas
 * sin su copia para funcionar sin conexión.
 *
 * Es un fallo invisible desde dentro: Teseo iba perfecta mientras rompía las
 * de al lado. Por eso se comprueba aquí y no a ojo.
 *
 * Se carga el sw.js de verdad en un entorno de mentira y se disparan sus
 * eventos, igual que haría el navegador.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RAIZ = path.join(__dirname, '..');
const DOMINIO = 'https://jaquintano.github.io';
const ALCANCE = DOMINIO + '/Teseo/';

/* --- El entorno de mentira ------------------------------------------- */

function montarEntorno() {
  const resolver = (x) => new URL(String(x && x.url || x), ALCANCE).href;

  class CajaFalsa {
    constructor(nombre) { this.nombre = nombre; this.cosas = new Map(); }
    async addAll(rutas) { rutas.forEach(r => this.cosas.set(resolver(r), 'contenido de ' + r)); }
    async put(peticion, respuesta) { this.cosas.set(resolver(peticion), respuesta); }
    async match(peticion) { return this.cosas.get(resolver(peticion)); }
    async keys() { return Array.from(this.cosas.keys()); }
  }

  const almacenes = new Map();
  const caches = {
    async open(nombre) {
      if (!almacenes.has(nombre)) almacenes.set(nombre, new CajaFalsa(nombre));
      return almacenes.get(nombre);
    },
    async keys() { return Array.from(almacenes.keys()); },
    async delete(nombre) { return almacenes.delete(nombre); },
    /* El match global: el que rebusca en TODAS las cajas del dominio. */
    async match(peticion) {
      for (const caja of almacenes.values()) {
        const hay = await caja.match(peticion);
        if (hay) return hay;
      }
      return undefined;
    }
  };

  const oyentes = {};
  const self = {
    addEventListener(tipo, fn) { (oyentes[tipo] = oyentes[tipo] || []).push(fn); },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    location: { origin: DOMINIO, href: ALCANCE + 'sw.js' },
    registration: { scope: ALCANCE },
    caches
  };

  let redCaida = false;
  const contexto = {
    self, caches, URL, console,
    fetch: async () => {
      if (redCaida) throw new Error('sin conexión');
      return { ok: true, cuerpo: 'de la red', clone() { return this; } };
    }
  };

  const fuente = fs.readFileSync(path.join(RAIZ, 'sw.js'), 'utf8');
  vm.runInNewContext(fuente, contexto, { filename: 'sw.js' });

  async function disparar(tipo, extra) {
    const esperas = [];
    let respuesta;
    const evento = Object.assign({
      waitUntil: (p) => esperas.push(p),
      respondWith: (p) => { respuesta = p; }
    }, extra || {});
    for (const fn of (oyentes[tipo] || [])) fn(evento);
    await Promise.all(esperas);
    return respuesta ? await respuesta : undefined;
  }

  return {
    caches, disparar, fuente,
    tirarLaRed: () => { redCaida = true; },
    peticion: (url) => ({ url: resolver(url), method: 'GET' }),
    sembrar: async (nombre, url, contenido) => {
      const c = await caches.open(nombre);
      await c.put({ url: resolver(url) }, contenido);
    }
  };
}

/* --- Las comprobaciones ---------------------------------------------- */

const pruebas = [];
function prueba(nombre, fn) { pruebas.push({ nombre, fn }); }
function afirmar(condicion, mensaje) {
  if (!condicion) throw new Error(mensaje || 'condición no cumplida');
}

const VECINAS = ['poules-v20', 'pesas-v7', 'reaccion-en-cadena-v3', 'reaccion-en-cadena-fuentes'];

prueba('Al actualizarse NO borra lo que guardan las demás apps del dominio', async () => {
  const e = montarEntorno();
  for (const n of VECINAS) await e.sembrar(n, '/x-' + n, 'de ' + n);

  await e.disparar('install');
  await e.disparar('activate');

  const quedan = await e.caches.keys();
  VECINAS.forEach((n) => afirmar(quedan.indexOf(n) >= 0,
    'Teseo ha borrado la caché de otra aplicación: ' + n));
});

prueba('Al actualizarse sí borra sus propias versiones viejas', async () => {
  const e = montarEntorno();
  await e.sembrar('teseo-v75', '/viejo', 'antiguo');
  await e.sembrar('teseo-v76', '/viejo', 'antiguo');
  for (const n of VECINAS) await e.sembrar(n, '/x-' + n, 'de ' + n);

  await e.disparar('install');
  await e.disparar('activate');

  const nuestras = (await e.caches.keys()).filter((k) => k.indexOf('teseo-') === 0);
  afirmar(nuestras.length === 1,
    'debería quedar sólo la caché de la versión actual, y quedan: ' + nuestras);
  afirmar(nuestras[0] !== 'teseo-v75' && nuestras[0] !== 'teseo-v76',
    'se ha quedado una versión vieja: ' + nuestras[0]);
});

prueba('Sin conexión no sirve ficheros de otra aplicación del dominio', async () => {
  const e = montarEntorno();
  await e.disparar('install');
  await e.disparar('activate');

  /* Ojo: hay que pedir algo que Teseo NO tenga guardado. Si se pide un
     fichero propio, lo encuentra en su caja por casualidad y la comprobación
     pasaría aunque el código estuviera mal. */
  const ruta = ALCANCE + 'datos/esto-no-lo-guardamos.json';
  await e.sembrar('poules-v20', ruta, 'ESTO ES DE POULES');

  e.tirarLaRed();
  const respuesta = await e.disparar('fetch', { request: e.peticion(ruta) });
  afirmar(respuesta !== 'ESTO ES DE POULES',
    'Teseo ha servido un fichero que pertenece a Poules');
});

prueba('Sin conexión sigue sirviendo sus propios ficheros guardados', async () => {
  const e = montarEntorno();
  await e.disparar('install');
  await e.disparar('activate');

  e.tirarLaRed();
  const respuesta = await e.disparar('fetch', { request: e.peticion('./css/estilos.css') });
  afirmar(respuesta && String(respuesta).indexOf('estilos.css') >= 0,
    'sin red debería servir su copia de estilos.css, y ha devuelto: ' + respuesta);
});

prueba('Todos los ficheros de la lista existen de verdad', async () => {
  const e = montarEntorno();
  const lista = (e.fuente.match(/const FICHEROS = \[([\s\S]*?)\n\];/) || [])[1] || '';
  const rutas = (lista.match(/'[^']+'/g) || []).map((s) => s.replace(/'/g, ''));
  afirmar(rutas.length > 30, 'no se ha podido leer la lista de ficheros');

  const faltan = rutas
    .filter((r) => r !== './')
    .filter((r) => !fs.existsSync(path.join(RAIZ, r)));
  afirmar(faltan.length === 0, 'el service worker guarda ficheros que no existen: ' + faltan);
});

prueba('La versión de sw.js y la de js/version.js coinciden', async () => {
  const sw = fs.readFileSync(path.join(RAIZ, 'sw.js'), 'utf8');
  const ver = fs.readFileSync(path.join(RAIZ, 'js/version.js'), 'utf8');
  const enSw = (sw.match(/const VERSION = PREFIJO \+ '([^']+)'/) || [])[1];
  const enVer = (ver.match(/export const VERSION = '([^']+)'/) || [])[1];
  afirmar(enSw && enVer, 'no se ha podido leer alguna de las dos versiones');
  afirmar(enSw === enVer,
    'las versiones no coinciden: sw.js dice ' + enSw + ' y js/version.js dice ' + enVer);
});

/* --- Lanzador --------------------------------------------------------- */

(async () => {
  let fallos = 0;
  for (const p of pruebas) {
    try { await p.fn(); console.log('  OK   ' + p.nombre); }
    catch (err) { fallos++; console.log('  FALLA ' + p.nombre); console.log('        ' + err.message); }
  }
  console.log('');
  console.log(fallos === 0
    ? pruebas.length + ' comprobaciones, todas correctas.'
    : fallos + ' de ' + pruebas.length + ' comprobaciones han fallado.');
  process.exit(fallos === 0 ? 0 : 1);
})();
