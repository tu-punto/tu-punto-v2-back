# Revisión de seguridad y validación de la API de entregas

Fecha: 29 de diciembre de 2026.

## Resultado y alcance

La funcionalidad de integración está implementada y sus pruebas funcionales pasan en un ambiente aislado. Esto no constituye una certificación de seguridad de toda la aplicación ni una verificación del despliegue real. La exposición pública requiere revisar los riesgos heredados que se detallan abajo, además de configurar HTTPS, MongoDB transaccional e índices.

Se revisaron `tu-punto-v2-back` y la nueva pantalla de `tu-punto-v2-front`. Se inspeccionó el contrato de `tp-catalog` para conservar su separación del nuevo ingreso externo. No se migró `tp-saas`, no se consultaron bases reales y no se enviaron notificaciones reales.

Guía para integradores: [external-delivery-api.md](./external-delivery-api.md). Contrato: [external-delivery-api.openapi.json](./external-delivery-api.openapi.json).

## Amenazas y controles implementados

| Riesgo | Control y evidencia |
| --- | --- |
| Usar productos o datos de otro vendedor | La identidad viene de la clave; filtros por propietario en cada integración, mapeo y referencia. Pruebas de producto ajeno y consulta de pedido desde otra conexión. |
| Robo de claves por respuestas del panel | DTO con campos explícitos y `keyHash` excluido por defecto. Clave aleatoria mostrada únicamente al crear/regenerar; respuestas sin caché; no se persiste en almacenamiento web. |
| Clave publicada en una página | El ingreso externo rechaza solicitudes con `Origin`; documentación exige uso de servidor a servidor. Pausa y regeneración probadas. Este control no sustituye el secreto de la clave. |
| Cuenta sin acceso o servicio | Revalidación del vendedor y servicio contratado, sucursales activas y origen habilitado para stock. No se admite cambiar `sellerId` desde el cuerpo. |
| Inyección por filtros o asignación de campos | Validación de objetos y lista cerrada de campos; identificadores escalares; límites de texto, cantidad y montos. No se utiliza un cuerpo del cliente como filtro o actualización MongoDB. |
| Modificar precios, comisiones o estado | Solo se aceptan los campos públicos del contrato. Precio y comisión de stock se resuelven desde Tu Punto; tarifas simples utilizan los builders actuales. |
| Dos entregas por reintentos simultáneos | Transacción, escritura de coordinación y registro único por conexión/referencia. Cuatro creaciones simultáneas del mismo pedido producen una entrega y un descuento. |
| Stock negativo o escrituras parciales | Comprobación y descuento condicional; pedido, ventas/paquete, stock y resultado en la misma transacción. Fallos intermedios probados en stock y simple. Competencia por última unidad probada. |
| Sobrescritura desde operaciones del panel | Cambio de stock por comparación e incremento, en vez de guardar un valor calculado sobre una lectura antigua. Se preservan los identificadores de sucursal/variante. |
| Saldos incorrectos al editar o eliminar pendientes | Una entrega externa pendiente todavía no generó crédito: su edición/eliminación no resta un saldo inexistente. Prueba de edición y eliminación con saldo conservado. |
| Peticiones masivas | Cuotas persistidas compartidas entre instancias, límites por clave/socket/global y panel. No se confía en `x-forwarded-for` arbitrario. El perímetro debe limitar tráfico antes de alcanzar la aplicación. |
| CSRF en gestión de claves | Mutaciones con cookie requieren un `Origin` exacto configurado del panel. Se probó rechazo desde otro origen. |
| Datos personales o internos en errores | Errores públicos por código; fallos desconocidos con referencia de diagnóstico. Actividad sin cuerpo completo ni nombres/teléfonos. Prueba con error interno que contiene una cadena que no debe salir en la respuesta. |
| SSRF o ejecución de entradas | El contrato no acepta URLs para descarga, código, plantillas, consultas ni comandos. No abre direcciones remitidas por el integrador. |

## Verificaciones realizadas

- `npm run test:external-api`: **17 comprobaciones aprobadas, 0 fallos y 0 omitidas**. Incluye un `mongod` nuevo con replica set, HTTP real sobre un puerto local aleatorio, autenticación, consultas, SKU, stock y simple, traslados con tarifa, concurrencia, rollback, edición/cancelación/eliminación y recuperación idempotente.
- Regresión: `node --test tests/externalPickupFine.test.js tests/sellerTools.test.js tests/personalInventory.test.js`: **13 aprobadas**.
- Frontend: `npm run build` —equivalente al comando de Vite ejecutado con límite de memoria—: **aprobado** después de actualizar dependencias.
- `npm run test:e2e:integrations`: **3 aprobadas**, con Chromium, respuestas API simuladas y capturas de escritorio/móvil. Comprueba creación, secreto de una sola vez, SKU, pausa, regeneración, actividad, documentación y error de servicio. No reemplaza una prueba contra un despliegue real.
- ESLint de los archivos nuevos y de navegación sin el archivo de rutas heredado: **sin errores ni advertencias**. Incluyendo `protectedRoutes.tsx` aparecen 12 advertencias preexistentes de `react-refresh/only-export-components`.
- La comprobación global de TypeScript del frontend encontró **409 errores en archivos anteriores a esta tarea**; ninguno en `IntegrationsPage.tsx` ni `api/externalIntegration.ts`. El build de Vite sí pasa; no se presenta como una corrección global de tipos.
- Se verifican los ejemplos JSON de la guía contra el parser real y se resuelven todas las referencias internas del archivo OpenAPI. Esto no equivale a certificar todos los clientes o herramientas OpenAPI de terceros.
- Se comprobó compilación del backend con la actualización de Mongoose, ajustando tipos de resultados `lean` y de DTOs; se conserva la forma de las respuestas existentes.

Las pruebas de MongoDB usan únicamente `tests/.tmp`, credenciales ficticias y un proceso propio con memoria/journal acotados. Su ajuste del mínimo de disco es exclusivo de la base temporal, no una recomendación de producción. El equipo tuvo problemas de memoria y espacio durante los primeros intentos; los resultados aprobados corresponden a ejecuciones posteriores completas. Solo se limpiaron archivos creados por estas pruebas.

## Dependencias: correcciones y riesgos pendientes

Se ejecutó `npm audit --omit=dev` para ambos proyectos. No se añadieron bibliotecas de ejecución para implementar la API o la interfaz.

Se actualizaron dentro de las ramas compatibles:

- Backend: Express **4.22.3**, Mongoose **8.24.15** y driver MongoDB **6.22.0**, este último mediante un override acotado a Mongoose. El override evita conservar el driver 6.20 fijado por el paquete. Las pruebas y compilación se ejecutaron con este conjunto.
- Frontend: Axios **1.23.0** y React Router DOM **6.30.6**.

Los avisos de Express, `body-parser`, `qs` y Axios desaparecieron de los reportes correspondientes. La actualización de Mongoose corrige sus avisos directos de sanitización/proyección; **sigue apareciendo afectado por avisos transitivos de su driver**, por lo que no se considera libre de vulnerabilidades. El driver 6.22 corrige el aviso de respuestas de consultas con timeout, pero no todos los avisos actuales del driver.

Resumen del último reporte de npm audit en esta revisión:

| Proyecto | Inicial | Después de las correcciones compatibles |
| --- | --- | --- |
| Backend | 68 entradas: 9 críticas, 46 altas, 11 moderadas, 2 bajas | 64 entradas: 9 críticas, 43 altas, 10 moderadas, 2 bajas |
| Frontend | 20 entradas: 2 críticas, 13 altas, 5 moderadas | 16 entradas: 1 crítica, 10 altas, 5 moderadas |

Estas cifras describen entradas de npm audit por paquete; no son un conteo de rutas explotables ni sustituyen el análisis de cada uso. La actualización cambió algunos riesgos sin reducir la severidad agregada de otros paquetes.

Pendientes relevantes:

1. **Driver MongoDB / Mongoose**: el reporte conserva avisos sobre validación SRV y OIDC. La API no acepta URI ni configuración de conexión desde solicitudes; esto limita su exposición directa, pero no elimina el aviso de la infraestructura de base de datos. Resolverlo requiere evaluar la migración a una rama corregida del driver y su versión de Mongoose, con regresión de toda la aplicación. Fuentes del reporte: [SRV](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c), [OIDC](https://github.com/advisories/GHSA-c5cf-gf4q-92vj).
2. **PDF y exportaciones**: siguen apareciendo paquetes como `jspdf`, `jspdf-autotable`, `exceljs` y sus dependencias. Las correcciones que recomienda npm incluyen cambios mayores o incluso cambios de rama que requieren revisar generación, estilos y exportaciones; no se ejecutó `npm audit fix --force`. El nuevo conector no acepta HTML o URLs para generar PDFs. Esto no certifica las otras rutas que ya usaban esas bibliotecas.
3. **Frontend heredado**: siguen apareciendo avisos en React Router y dependencias de PDF/Excel; `xlsx` no ofrece una corrección en npm según el reporte. No se sustituyó el sistema de hojas de cálculo en esta tarea.
4. **Otros paquetes del backend**: quedan avisos en componentes de almacenamiento, carga de archivos, autenticación y herramientas anteriores. `aws-sdk` v2 también informa fin de soporte. Deben revisarse en un trabajo de actualización de dependencias con alcance de aplicación completa.
5. El entorno de ejecución usado fue Node 21.7.3. npm muestra una incompatibilidad de motor de `nanoid@6` bajo `docx`, anterior a los paquetes agregados por esta tarea. La versión de Node para producción y esos generadores de documentos deben revisarse como parte del despliegue.

**No se declara el sistema completo apto para exposición pública sin atender o evaluar explícitamente estos pendientes.** Mantener la API deshabilitada por configuración hasta completar la revisión del ambiente es el estado de entrega seguro. El cliente no puede proporcionar nombres de bases, URI de MongoDB, filtros libres, proyecciones, archivos ni comandos mediante el nuevo contrato.

## Habilitación y límites operativos

- El código no cambia `.env` ni habilita producción. Se requiere establecer `EXTERNAL_DELIVERY_API_ENABLED=true` deliberadamente en el ambiente elegido.
- El arranque del conector exige un replica set/clúster con transacciones y prepara índices propios. Se reconcilia el contador global de guías sin disminuirlo.
- Se eliminó la declaración duplicada de índice de guía en dos esquemas. Un índice no único ya existente con el mismo nombre requiere migración operativa controlada; no se elimina automáticamente. Revisar duplicados antes de cualquier reemplazo.
- Incluir `docs/` en el artefacto; configurar HTTPS, orígenes exactos del panel, límites del proxy, monitoreo sin secretos y copias de seguridad consistentes con idempotencia y stock.
- La API v1 se limita a retiro y traslado entre sucursales habilitadas. No implementa domicilio, edición/cancelación externa, OAuth ni conectores específicos de plataformas.
- Cancelar no demuestra devolución física. La restauración de inventario continúa con el flujo autorizado de eliminación de ventas/pedido. La referencia externa se conserva aun después de eliminar la entrega.
- La creación externa no confirma cobros, impresión o recepción física y no dispara mensajes automáticos. El personal conserva las operaciones posteriores.

El siguiente paso es revisar este informe con administración, remediar o evaluar los riesgos heredados y desplegar primero en pruebas. No se ejecutó un despliegue ni una prueba con usuarios reales.
