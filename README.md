# Props 3D

Visor y editor de la base de props 3D por nivel: https://bff.elissirgames.com/props/

Este repo es solo la página (público, sin datos). Los datos y las imágenes viven en el repo privado
`Elissir/BBH-Roadmap`, carpeta `props/`; se entra con el token de GitHub del portal y cada cambio
queda como un commit de quien lo hizo.

| Archivo | Qué es |
|---------|--------|
| `index.html` | el visor (interfaz, estilos y lógica) |
| `remoto.js` | lectura/escritura de `props/` en el repo de datos, caché de imágenes y mezcla de cambios simultáneos |

## Probar en local

En `localhost` el visor no pide token: lee los datos de `_datos/props/` (copia de la carpeta `props/`
del repo de datos, ignorada por git) y los guardados quedan en memoria (`window.__commits` en la consola).
