# Props 3D

Visor y editor de la base de props 3D por nivel: https://bff.elissirgames.com/props/

Este repo es solo la página (público, sin datos). Los datos viven en Supabase (tablas `props_niveles`,
`props`, `props_concepts`, `props_kits`) y las imágenes en su Storage (bucket privado `props`).
Se entra con el login de Google del portal (`/sesion.js`); cada cambio queda en la tabla `cambios`
con quién lo hizo.

| Archivo | Qué es |
|---------|--------|
| `index.html` | el visor (interfaz, estilos y lógica) |
| `remoto.js` | lectura/escritura en Supabase (solo las columnas que cambiaron), caché de imágenes y mezcla de lo editado mientras se guardaba |

## Probar en local

En `localhost` no hay login: lee los datos de `_datos/props/` (formato viejo de archivos, ignorado por
git) y los guardados quedan en memoria (`window.__remoto` tiene las filas, `window.__escrituras` lo
que se mandó).
