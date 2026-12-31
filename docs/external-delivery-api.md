# API de entregas de Tu Punto

Versión del contrato: 1.0. Fecha: 29 de diciembre de 2026.

Esta guía está dirigida a vendedores y a las personas que desarrollan sus tiendas, catálogos o sistemas. La integración registra entregas en Tu Punto sin tener que cargarlas manualmente en el panel.

## Antes de empezar: quién hace cada parte

Conectar un sistema requiere configurar la cuenta en Tu Punto y desarrollar la conexión en el sistema externo. Crear una clave o importar el archivo OpenAPI no conecta automáticamente una tienda, catálogo o página.

| Responsable | Qué debe hacer | Dónde se explica |
| --- | --- | --- |
| Administración de Tu Punto | Preparar la base de datos con transacciones, desplegar y habilitar la API, confirmar la URL del ambiente y la disponibilidad del servicio. | Sección 16. |
| Vendedor | Crear una integración, guardar su clave y, si trabaja con stock, vincular sus SKU con productos, variantes y sucursales de Tu Punto. | Secciones 1 a 3. |
| Desarrollador del sistema externo | Programar las solicitudes desde su servidor, convertir los datos de su sistema al formato de la API y gestionar resultados, errores y reintentos. | Apartado siguiente a la sección 3 y secciones 4 a 15. |

**Disponibilidad:** recibir estos documentos no significa que la API ya esté habilitada. Espera la confirmación de administración antes de enviar entregas reales. Al 30 de diciembre de 2026, la habilitación de producción está pendiente de preparar MongoDB como replica set y activar la API. Esta preparación la realiza administración una vez por ambiente; no debe hacerla cada vendedor.

**Qué archivo usar:** `external-delivery-api.md` es esta guía paso a paso. `external-delivery-api.openapi.json` es el contrato técnico para importar en Postman, Swagger u otra herramienta compatible. Sirve para explorar y preparar solicitudes; no instala un conector ni programa el envío automático de pedidos. Comparte ambos archivos con quien desarrolla tu sistema.

## 1. Qué necesitas

- Una cuenta de vendedor con acceso vigente a Tu Punto.
- Sucursales habilitadas en tu cuenta. Para paquetes simples, el servicio por paquete debe estar contratado en origen y destino, y debe existir la configuración de tarifas de la ruta.
- Para stock: productos propios, variantes visibles y existencias en la sucursal de origen.
- Un servidor propio o una función de backend capaz de enviar HTTPS. La clave no se usa directamente en una página web pública ni aplicación móvil.
- La URL base del backend de Tu Punto, proporcionada por administración. No es necesariamente la dirección del panel ni la del catálogo.

La integración actual trabaja con retiro en sucursal y traslado entre sucursales habilitadas. El contrato v1 no acepta direcciones de domicilio, vendedores externos sin cuenta, confirmaciones de pago ni cambios de estado. Un sistema que necesite entrega a domicilio requiere una ampliación explícita del contrato.

Para stock, el origen debe tener servicio de almacenamiento o exhibición habilitado. Una cuenta con solo servicio simple no puede utilizar la API para consumir inventario.

## 2. Elegir el tipo de entrega

| Tipo | Uso | Qué hace Tu Punto |
| --- | --- | --- |
| `stock` | Productos ya almacenados en Tu Punto | Resuelve SKU, variante y precio; verifica y descuenta stock; crea pedido y ventas. |
| `simple` | Un paquete del vendedor sin consumir inventario | Calcula tarifas del servicio; crea paquete y pedido relacionados; registra el valor de mercancía que debe cobrarse. |

Ambos empiezan en `En Espera`. Registrar por API no demuestra recepción física del paquete, impresión de etiqueta, pago recibido ni entrega al destinatario. Estos hechos se registran en el flujo operativo del personal. La API no envía automáticamente mensajes a clientes ni registra dinero recibido.

## 3. Crear y configurar una conexión

1. Ingresa al panel con tu cuenta de vendedor y abre **Integraciones**.
2. Pulsa **Crear integración** y escribe un nombre que reconozcas, por ejemplo “Mi tienda online”.
3. Copia la clave que aparece. Se muestra una sola vez. Guárdala como secreto o variable de entorno en el servidor de tu sistema.
4. Selecciona la conexión en la tabla. Si crearás pedidos con stock, abre **SKU de productos → Vincular SKU**.
5. Escribe el SKU utilizado en tu tienda y selecciona el producto, variante y sucursal de Tu Punto. Si no aparece, usa “Más productos” o revisa la habilitación del producto/sucursal.
6. Guarda el vínculo. Cada SKU identifica exactamente una variante en una sucursal por integración. Distingue mayúsculas y minúsculas. Guardar el mismo SKU actualiza el vínculo.
7. En **Guía de uso** encontrarás el endpoint de este ambiente y el contrato OpenAPI.

Para la misma variante almacenada en dos sucursales usa SKU externos distintos, por ejemplo `CAM-AZ-M-CENTRO` y `CAM-AZ-M-NORTE`. No envíes dos alias de la misma variante en un pedido: utiliza un único SKU y su cantidad total.

Los paquetes simples no necesitan mapeos. Si una ruta no está disponible, pide a administración que revise sucursales, servicio y tarifas; no puedes suministrar una tarifa manual desde la API.

### Qué debe programar el desarrollador en el sistema externo

Después de configurar la integración en Tu Punto, realiza estos pasos en el backend de la tienda, catálogo o sistema que enviará las entregas:

1. **Guardar la configuración.** Configura la URL del ambiente y la clave API como secretos o variables de entorno del servidor (sección 4). Usa claves distintas para pruebas y producción. El navegador debe llamar a tu backend; tu backend llama a Tu Punto.
2. **Definir cuándo crear la entrega.** Elige el evento de tu sistema que debe enviarla, por ejemplo una confirmación del operador. Configurar esta API no hace que Tu Punto detecte automáticamente las compras de tu tienda. El cobro o la confirmación de pago de tu sistema tampoco se registra automáticamente como pago en Tu Punto.
3. **Preparar los datos.** Elige `stock` o `simple`, consulta los recursos habilitados y convierte los datos del pedido al formato de las secciones 5 a 7. En stock, usa los SKU previamente vinculados; en simple no necesitas esos vínculos. Las tarifas y los precios que calcula Tu Punto siguen las reglas descritas en esta guía.
4. **Asignar una referencia estable.** Guarda un `externalOrderId` único para cada pedido que quieras registrar en esa integración. Conserva la misma referencia y el mismo contenido cuando reintentes esa entrega; no generes una referencia nueva por cada intento (secciones 9 y 10).
5. **Enviar y guardar el resultado.** Llama a `POST /integration/deliveries` desde el servidor con la autenticación indicada. Guarda la referencia, los identificadores y la respuesta de Tu Punto asociados al pedido de tu sistema. Revisa los ejemplos cURL y JavaScript de las secciones 11 y 12.
6. **Gestionar fallos y consultas.** Si se pierde la respuesta, consulta la referencia o reintenta según la sección 10. Aplica el tratamiento de errores y límites de las secciones 13 y 14; muestra al operador si la entrega quedó registrada o necesita revisión. La consulta de la sección 9 permite recuperar el resultado y el estado actual; programa esa consulta si tu sistema necesita mostrarlo.
7. **Probar antes de automatizar.** Coordina un ambiente de pruebas con administración. Comprueba creación, consulta, repetición de una solicitud sin duplicar entregas y tratamiento de errores. Prueba cada tipo de entrega que vayas a utilizar. Solo envía pedidos reales cuando administración confirme la habilitación de producción.

Si tu plataforma no permite ejecutar código de servidor, necesitarás que tu desarrollador prepare un backend o un conector con esa capacidad. No coloques la clave API en scripts públicos para sustituir ese backend.

## 4. URL y autenticación

Configura en el servidor de tu sistema:

```dotenv
TU_PUNTO_BASE_URL=https://BACKEND-PROPORCIONADO-POR-ADMINISTRACION
TU_PUNTO_API_KEY=CLAVE_COPIADA_DEL_PANEL
```

Los valores anteriores son marcadores, no credenciales ni una URL de producción. Cada ambiente debe tener sus propios datos y claves.

Envía en cada solicitud:

```http
Authorization: Bearer CLAVE_COPIADA_DEL_PANEL
Content-Type: application/json
```

Las claves generadas empiezan por `tp_live_`. No son el JWT de tu sesión del panel ni el token interno del catálogo. No envíes `sellerId`: Tu Punto identifica al vendedor a partir de la clave. No envíes cookies del panel.

Las solicitudes con encabezado `Origin` se rechazan en el ingreso externo. Conecta tu backend con Tu Punto, y tu página con tu propio backend. CORS no protege una clave incluida en JavaScript público.

## 5. Consultar sucursales y SKU disponibles

```http
GET /integration/resources?page=1&limit=20
Authorization: Bearer CLAVE
```

Ejemplo de respuesta:

```json
{
  "success": true,
  "branches": [
    { "id": "aaaaaaaaaaaaaaaaaaaaaaaa", "name": "Centro", "simpleEnabled": true }
  ],
  "skus": [
    { "sku": "CAM-AZ-M-CENTRO", "originBranchId": "aaaaaaaaaaaaaaaaaaaaaaaa" }
  ],
  "page": 1,
  "limit": 20
}
```

Solo devuelve sucursales habilitadas para tu cuenta y mapeos de la conexión autenticada. `simpleEnabled` indica habilitación del servicio en esa sucursal, no garantiza que todas las combinaciones de origen y destino tengan tarifa. La disponibilidad final se verifica al crear. Si una página de SKU está completa, consulta la siguiente hasta recibir menos elementos que `limit`. No se expone inventario ni información de otros vendedores.

## 6. Crear una entrega con stock

```http
POST /integration/deliveries
```

```json
{
  "externalOrderId": "tienda:pedido-1001",
  "type": "stock",
  "customer": {
    "name": "Cliente de ejemplo",
    "phone": "+59170000000"
  },
  "delivery": {
    "originBranchId": "aaaaaaaaaaaaaaaaaaaaaaaa",
    "destinationBranchId": "aaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "items": [
    { "sku": "CAM-AZ-M-CENTRO", "quantity": 2 }
  ]
}
```

Los identificadores son ficticios. Reemplázalos por los obtenidos en `/integration/resources` y crea el mapeo del SKU antes de usarlo. Origen y destino iguales representan retiro en la misma sucursal. Para un traslado, utiliza una sucursal destino habilitada y una ruta con tarifa configurada.

### Campos comunes

| Campo | Requerido | Regla |
| --- | --- | --- |
| `externalOrderId` | Sí | Identificador estable de tu pedido; 1–100 caracteres ASCII, comienza con letra o número y admite letras, números, `.`, `_`, `:`, `-`. Único por conexión. |
| `type` | Sí | `stock` o `simple`. |
| `customer.name` | Sí | Texto de 1–120 caracteres. |
| `customer.phone` | Sí | Texto de 6–30 caracteres; números y, opcionalmente, `+`, espacios, paréntesis y guiones. |
| `delivery.originBranchId` | Sí | ID MongoDB de 24 caracteres hexadecimales, habilitado para tu vendedor. |
| `delivery.destinationBranchId` | Sí | Igual formato; debe estar habilitado para tu vendedor y servicio. |

### Campos de stock

| Campo | Regla |
| --- | --- |
| `items` | Entre 1 y 50 líneas. No puede coexistir con `package`. |
| `items[].sku` | Texto de 1–100 caracteres, previamente vinculado en esta integración y origen. |
| `items[].quantity` | Número entero entre 1 y 1000; no una cadena de texto. |

Las líneas repetidas del mismo SKU se agrupan; la cantidad acumulada no puede superar 1000. Todos los SKU del pedido deben estar vinculados a la sucursal de origen indicada. Los productos ocultos, temporales, ajenos o desvinculados no son válidos para stock. El precio utilizado es el precio configurado de la variante al crear; la API v1 no admite precios negociados ni selección de promociones desde el cliente.

Tu Punto calcula la comisión a partir de la configuración del vendedor y sucursal. El cliente no puede modificar precio, comisión ni existencias. Si una línea no tiene stock, no se guarda parcialmente el pedido ni se descuentan las demás líneas.

## 7. Crear una entrega simple

```json
{
  "externalOrderId": "tienda:paquete-2001",
  "type": "simple",
  "customer": {
    "name": "Cliente de ejemplo",
    "phone": "+59170000000"
  },
  "delivery": {
    "originBranchId": "aaaaaaaaaaaaaaaaaaaaaaaa",
    "destinationBranchId": "bbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "package": {
    "description": "Caja con dos prendas",
    "size": "estandar",
    "spaces": 1,
    "collectionAmount": 150
  }
}
```

| Campo | Requerido | Regla |
| --- | --- | --- |
| `package.description` | Sí | Texto de 1–500 caracteres. |
| `package.size` | No | `estandar` o `grande`; predeterminado `estandar`. El sistema aplica las reglas vigentes de espacios/tamaño. |
| `package.spaces` | No | Entero de 1–100; predeterminado 1. Debe representar el espacio físico real. |
| `package.collectionAmount` | No | Valor de mercancía a cobrar al destinatario en BOB, de 0 a 100000 y hasta dos decimales; predeterminado 0. |

No envíes `items` en este tipo de solicitud. El vendedor/remitente se obtiene de tu cuenta, no se permite elegir otra persona.

**Ejemplo de cobro:** `collectionAmount: 150` significa cobrar Bs 150 por la mercancía. La tarifa del servicio y la parte que cubre el vendedor se calculan aparte según su configuración. Enviar 150 no confirma ningún pago recibido. Un valor 0 tampoco convierte la tarifa del servicio en gratuita.

El paquete queda vinculado al pedido, con guía asignada y sin etiqueta marcada como impresa. El personal debe recibirlo, verificar tamaño y contenido, imprimir lo necesario y continuar el flujo habitual. No se envían claves ni datos bancarios por esta API.

## 8. Respuesta de creación

Primera creación: HTTP `201`.

```json
{
  "success": true,
  "externalOrderId": "tienda:pedido-1001",
  "type": "stock",
  "shippingId": "cccccccccccccccccccccccc",
  "status": "En Espera",
  "guide": "AA-00001-0",
  "trackingCode": "CODIGO_DE_SEGUIMIENTO_GENERADO",
  "currency": "BOB",
  "deliveryCharge": 0,
  "duplicate": false
}
```

Una entrega simple también incluye `packageId`. `deliveryCharge` es el cargo de traslado del pedido, no el importe total a cobrar por mercancía más servicio simple. Una repetición válida devuelve HTTP `200`, `duplicate: true` y el resultado original; no representa una nueva entrega.

La guía y el código de seguimiento son generados por Tu Punto. Conserva `shippingId`, la referencia externa y el resultado en tu sistema. Trata el código de seguimiento como información privada del pedido y compártelo solo con su destinatario. No se devuelve una imagen QR ni se imprime una etiqueta mediante esta llamada.

## 9. Consultar un pedido y recuperar respuestas perdidas

```http
GET /integration/deliveries/tienda%3Apedido-1001
```

La consulta requiere la clave de la misma conexión. Devuelve los datos de creación más:

- `outcome`: `success` o `failed`.
- `currentStatus`: estado actual del pedido creado, o `null` si fue eliminado.
- `deleted`: `true` cuando la referencia se conserva pero la entrega ya no existe.

Un intento fallido registrado devuelve `outcome: "failed"` y un error seguro. Una referencia inexistente devuelve `404 ORDER_NOT_FOUND`. Los registros anteriores a esta versión pueden tener solo identificadores, sin guía ni snapshot completo; no se reconstruyen datos faltantes.

Utiliza `encodeURIComponent(externalOrderId)` al construir la URL. No uses el resultado de la creación para inferir el estado actual después de varios días: consulta esta ruta.

## 10. Evitar duplicados y reintentar correctamente

1. Asigna `externalOrderId` una sola vez, al crear el pedido en tu sistema. Guárdalo antes de llamar a Tu Punto.
2. En todos los reintentos utiliza la misma referencia y el mismo contenido.
3. Si recibes `201` o `200` con `success: true`, conserva el resultado y termina el envío.
4. Si hay timeout o se corta la conexión, consulta el resultado antes de decidir qué hacer. Un timeout no demuestra que el pedido haya fallado.
5. Si aún no aparece, repite la solicitud original con espera progresiva, por ejemplo 2, 4, 8 y 16 segundos. Si el resultado sigue incierto, conserva la referencia y solicita revisión; no generes automáticamente otra referencia.
6. Para `429`, respeta `Retry-After`. Limita reintentos y concurrencia en tu servidor.

Dos solicitudes simultáneas iguales crean un solo pedido. Cambiar el orden de propiedades JSON o agrupar cantidades del mismo SKU no cambia la identidad normalizada. Cambiar cliente, ruta, tipo o cantidades después de crear devuelve `409 ORDER_CONFLICT`. Para modificar una entrega ya creada, utiliza el flujo autorizado del panel; esta API no ofrece edición ni cancelación.

Los errores de formato previos a creación no consumen una referencia de pedido. Algunos fallos de negocio quedan registrados con su contenido: reintenta el mismo contenido después de resolver la causa; si necesitas corregirlo y recibes `ORDER_CONFLICT`, usa una referencia nueva solo tras confirmar que no hubo una creación anterior.

La idempotencia está limitada a una conexión. Crear otra integración y enviar la misma referencia puede producir otro pedido. Regenerar una clave conserva la conexión y sus referencias; crear otra conexión no las transfiere. Eliminar un pedido desde el panel no libera su referencia: un reintento no lo recrea.

Cancelar el estado de una entrega sigue el flujo operativo habitual y no demuestra una devolución física del producto. Para devolver existencias al inventario se debe realizar la eliminación autorizada de la venta/pedido según el flujo interno. La API externa no puede ejecutar estas acciones.

## 11. Ejemplo cURL

Estos comandos son para Bash. Configura las variables como secretos en el entorno de ejecución y reemplaza sucursales y SKU por valores reales del ambiente de pruebas.

```bash
curl --fail-with-body --request POST \
  "$TU_PUNTO_BASE_URL/integration/deliveries" \
  --header "Authorization: Bearer $TU_PUNTO_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
    "externalOrderId": "prueba:1001",
    "type": "stock",
    "customer": {"name": "Cliente de prueba", "phone": "+59170000000"},
    "delivery": {
      "originBranchId": "aaaaaaaaaaaaaaaaaaaaaaaa",
      "destinationBranchId": "aaaaaaaaaaaaaaaaaaaaaaaa"
    },
    "items": [{"sku": "SKU-DE-PRUEBA", "quantity": 1}]
  }'
```

```bash
curl --fail-with-body \
  "$TU_PUNTO_BASE_URL/integration/deliveries/prueba%3A1001" \
  --header "Authorization: Bearer $TU_PUNTO_API_KEY"
```

No pegues claves en tickets, capturas ni historiales compartidos. El primer comando crea una entrega si los datos y configuración son válidos; ejecútalo primero en pruebas.

## 12. Ejemplo JavaScript de servidor

El siguiente módulo utiliza `fetch` del entorno Node.js de tu servidor. No lo incluyas en un bundle de navegador.

```javascript
const baseUrl = process.env.TU_PUNTO_BASE_URL?.replace(/\/$/, "");
const key = process.env.TU_PUNTO_API_KEY;
if (!baseUrl || !key) throw new Error("Falta configurar la integración de Tu Punto");

async function callTuPunto(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json"
    },
    signal: AbortSignal.timeout(30000)
  });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error?.message || "Solicitud no completada");
    error.status = response.status;
    error.code = body.error?.code;
    error.retryAfter = response.headers.get("retry-after");
    throw error;
  }
  return body;
}

export function createTuPuntoDelivery(payload) {
  // payload debe proceder de un pedido autorizado y persistido en tu sistema.
  return callTuPunto("/integration/deliveries", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function findTuPuntoDelivery(externalOrderId) {
  return callTuPunto(`/integration/deliveries/${encodeURIComponent(externalOrderId)}`);
}
```

Tu endpoint propio debe autenticar a sus usuarios, verificar que realmente autorizaron el pedido y limitar solicitudes. No construyas un proxy público que permita a cualquier visitante enviar cuerpos arbitrarios a Tu Punto usando tu clave. No registres el encabezado `Authorization` en logs.

## 13. Errores y soluciones

```json
{
  "success": false,
  "error": {
    "code": "UNKNOWN_SKU",
    "message": "SKU no configurado para la sucursal de origen"
  }
}
```

| HTTP / código | Qué revisar |
| --- | --- |
| `400 INVALID_REQUEST` | Campos obligatorios, tipos, longitudes y campos extra. No envíes objetos en IDs, precios, estados ni atributos internos. |
| `400 INVALID_JSON` | Cuerpo JSON mal formado. |
| `400 UNKNOWN_SKU` | Mapeo de la conexión y sucursal de origen; mayúsculas/minúsculas del SKU. |
| `400 INVALID_MAPPING` | El producto o variante puede estar oculto, eliminado o pertenecer a otra cuenta. |
| `400 DUPLICATE_VARIANT` | Dos SKU distintos apuntan a una variante; utiliza solo uno. |
| `400 ROUTE_UNAVAILABLE` | Sucursal inexistente o ruta sin tarifa. |
| `400 SIMPLE_SERVICE_UNAVAILABLE` | Servicio simple, ruta, tamaño/espacios y tarifas del vendedor. |
| `401 INVALID_API_KEY` | Clave ausente, formato incorrecto, reemplazada o conexión pausada. |
| `403 SELLER_UNAVAILABLE` | Acceso del vendedor no habilitado. Contacta a administración. |
| `403 BRANCH_NOT_ALLOWED` | Origen/destino no habilitados para tu cuenta o servicio. |
| `403 STOCK_SERVICE_UNAVAILABLE` | El origen no tiene servicio de almacenamiento o exhibición habilitado. |
| `403 SERVER_SIDE_ONLY` | La llamada incluye `Origin`; trasládala al servidor de tu sistema. |
| `404 ORDER_NOT_FOUND` | No hay resultado para esta referencia en esta conexión. |
| `409 ORDER_CONFLICT` | La referencia está asociada a otro contenido; revisa el pedido previo. |
| `409 ORDER_BUSY` | Procesamiento concurrente; consulta y repite exactamente el contenido original. |
| `409 INSUFFICIENT_STOCK` | Existencias insuficientes; no se creó parcialmente. |
| `409 PRICE_UNAVAILABLE` | Administración debe revisar el precio configurado de la variante. |
| `413 PAYLOAD_TOO_LARGE` | El cuerpo supera 32 KiB. |
| `415 JSON_REQUIRED` | Envía `Content-Type: application/json`. |
| `429 RATE_LIMITED` | Espera el tiempo indicado en `Retry-After`. |
| `503 API_DISABLED` | Administración todavía no habilitó el conector en ese ambiente. |
| `503 MAINTENANCE` | Servicio temporalmente pausado por mantenimiento. |
| `503 TRANSACTIONS_REQUIRED` | La instalación necesita MongoDB con transacciones. |
| `503 SETUP_REQUIRED` | Configuración operativa interna incompleta. Contacta a administración. |
| `503 SERVICE_UNAVAILABLE` | Resultado no confirmado. Consulta antes de reintentar; proporciona la referencia de diagnóstico si aparece. |

Decide por `error.code`, no por el texto del mensaje. No reintentes indefinidamente los errores de validación o permisos. Los errores internos no incluyen trazas ni detalles de la base de datos.

## 14. Límites y actividad

- 20 conexiones por vendedor; 1000 mapeos de SKU por conexión.
- Cuerpo de hasta 32 KiB; 50 líneas y cantidad acumulada máxima de 1000 por SKU.
- 60 solicitudes por minuto por conexión, compartidas entre creación, consulta y recursos.
- 300 solicitudes por minuto por dirección del socket y 1000 globales por minuto en el ingreso externo.
- Administración del panel: 120 solicitudes por minuto por vendedor.
- Ventanas fijas de un minuto; la capacidad no utilizada no se acumula. `Retry-After: 60` es una espera conservadora.
- Paginación: `page` de 1 a 10000 y `limit` de 1 a 100; predeterminado 20.

Las cuotas se guardan en MongoDB y se comparten entre instancias. Si hay un proxy, el límite por socket es agregado para ese proxy; administración debe complementar con límites por cliente en el perímetro. El backend no confía en un `x-forwarded-for` arbitrario.

La pestaña **Solicitudes recientes** conserva 30 días de actividad autenticada de creación, con referencia externa, fecha, tipo y código de resultado. No almacena el cuerpo completo, nombre/teléfono del cliente ni la clave. Las solicitudes rechazadas antes de autenticar, los cuerpos que no pueden parsearse y algunas fallas de infraestructura no aparecen en esa pestaña. Los resultados de idempotencia se conservan mientras exista la integración; no elimines sus registros al limpiar actividad.

## 15. Pausar, regenerar y actuar ante exposición de una clave

**Pausar** impide nuevas solicitudes. Los pedidos existentes permanecen. Una operación que ya se confirmó antes de la pausa sigue existiendo.

**Regenerar clave** invalida la anterior para futuras solicitudes y muestra el nuevo secreto una vez. Mantiene mapeos e identificadores externos. Si la conexión estaba pausada, regenerarla no la activa automáticamente.

Si una clave se publicó o compartió por error: pausa la conexión, regenera la clave, reemplázala en tu servidor y revisa actividad y pedidos antes de reactivar. No basta con borrar la clave de una captura o repositorio. El alcance de la clave permite registrar pedidos y consultar resultados de esa conexión: trátala como una credencial sensible.

## 16. Puesta en marcha para administración

1. Desplegar backend y frontend de esta versión en un ambiente de pruebas separado. Mantener `EXTERNAL_DELIVERY_API_ENABLED` ausente o distinto de `true` hasta preparar el entorno.
2. Usar MongoDB replica set o clúster con transacciones. Nunca utilizar una base de producción como base de pruebas. No hay fallback silencioso a escrituras parciales.
3. Verificar índices únicos existentes en `ExternalIntegration.keyHash` y `ExternalIntegrationDelivery(integrationId, externalOrderId)`, y resolver datos duplicados antes de habilitar. No borrar registros para forzar que pase el índice.

   Revisar también `Pedido.numero_guia` y `VentaExterna.numero_guia`: se eliminó una declaración duplicada de índice en los esquemas. Una instalación antigua puede conservar un índice no único con el mismo nombre; su reemplazo requiere revisión de duplicados y una migración operativa controlada. No se eliminan índices existentes automáticamente. El contador global de guía se reconcilia al iniciar sin disminuir su valor.
4. Establecer `EXTERNAL_DELIVERY_API_ENABLED=true`. Al iniciar se crean/comprueban los índices del conector. Si falla, corregir la causa antes de recibir tráfico. `Counter.key` también debe ser único; los números de guía se asignan con el contador habitual.
5. Servir por HTTPS, configurar `CLIENT_URL` y `CLIENT_URL_2` con los orígenes exactos del panel y sin barra final, y establecer límites y protección de tráfico en el proxy. Los límites de aplicación no sustituyen protección frente a saturación de red.
6. Incluir la carpeta `docs/` del backend en el artefacto desplegado: las rutas `/integration/docs` y `/integration/openapi.json` sirven los archivos desde esa carpeta. La carpeta `dist/` por sí sola no los contiene.
7. Confirmar servicio del vendedor, sucursales, tarifas, categoría operativa y productos. Probar un stock y un simple con datos ficticios y repetir cada solicitud para verificar idempotencia.
8. Ejecutar `npm run test:external-api`: usa un proceso `mongod` local con replica set temporal en `tests/.tmp`, nunca `MONGO_DB_URL`. Si el binario no está en la ruta habitual, indicar `MONGOD_PATH`. Revisar el resultado: una prueba omitida no verifica MongoDB.
9. Compilar backend y frontend, revisar logs sin secretos, comprobar pausa/regeneración y verificar la experiencia móvil antes de habilitar vendedores reales.
10. Mantener copias de seguridad coherentes de pedidos, stock y registros de idempotencia. Una restauración parcial puede romper la garantía de no duplicación. Las notificaciones no forman parte de la confirmación del conector.

Esta implementación limita la superficie del nuevo conector; no certifica toda la aplicación ni garantiza ausencia absoluta de vulnerabilidades. La revisión debe considerar configuración HTTPS, permisos de infraestructura, dependencias y rutas ajenas a esta API por separado. Conserva las claves fuera de repositorios y aplica las actualizaciones de seguridad correspondientes.

## 17. Contrato y soporte

Contrato OpenAPI: `GET /integration/openapi.json`, sin clave. Puedes importarlo en una herramienta compatible con OpenAPI 3.0. La guía también está disponible en `GET /integration/docs`.

Para administración, el informe de controles, pruebas y vulnerabilidades heredadas está en el repositorio: `docs/external-delivery-api-security.md`. Revisarlo antes de habilitar el ambiente públicamente.

Al pedir ayuda, proporciona ambiente, nombre de conexión, referencia externa, fecha y `error.code` o referencia de diagnóstico. No envíes la clave, cookies, contraseña ni datos personales completos del cliente.
