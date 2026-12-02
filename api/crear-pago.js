
const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método no permitido" });
  }

  try {
    const apiKey = process.env.FLOW_SANDBOX_API_KEY;
    const secretKey = process.env.FLOW_SANDBOX_SECRET_KEY;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const adminUserId = process.env.ADMIN_USER_ID;

    if (!apiKey || !secretKey || !supabaseUrl ||
        !serviceKey || !anonKey || !adminUserId) {
      throw new Error("Faltan variables de configuración");
    }

    const reservaId = Number(req.body?.reserva_id);
    const tipoPago = req.body?.tipo_pago || "abono";
    const tokenPago = req.body?.token_pago;

    if (!Number.isSafeInteger(reservaId) || reservaId <= 0) {
      return res.status(400).json({ error: "Reserva inválida" });
    }

    if (!["abono", "saldo"].includes(tipoPago)) {
      return res.status(400).json({ error: "Tipo de pago inválido" });
    }

    const headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json"
    };

    // El cobro del saldo exige autenticar al administrador.
    if (tipoPago === "saldo") {
      const autorizacion = req.headers.authorization || "";
      const coincidencia = autorizacion.match(/^Bearer\s+(.+)$/i);

      if (!coincidencia) {
        return res.status(401).json({
          error: "Debes iniciar sesión como administrador"
        });
      }

      const respuestaUsuario = await fetch(
        `${supabaseUrl}/auth/v1/user`,
        {
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${coincidencia[1]}`
          }
        }
      );

      if (!respuestaUsuario.ok) {
        return res.status(401).json({
          error: "Sesión de administrador inválida"
        });
      }

      const usuario = await respuestaUsuario.json();

      if (usuario.id !== adminUserId) {
        return res.status(403).json({
          error: "No tienes autorización para cobrar el saldo"
        });
      }
    } else {
      // El abono inicial conserva su autorización por token.
      if (
        typeof tokenPago !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tokenPago)
      ) {
        return res.status(400).json({
          error: "Datos de reserva inválidos"
        });
      }
    }

    // Consultar la reserva desde el servidor.
    const urlReserva = new URL(`${supabaseUrl}/rest/v1/reservas`);
    urlReserva.searchParams.set("id", `eq.${reservaId}`);
    urlReserva.searchParams.set(
      "select",
      "id,estado,email,monto_pagado,saldo_pendiente,monto_abono_requerido"
    );

    if (tipoPago === "abono") {
      urlReserva.searchParams.set("token_pago", `eq.${tokenPago}`);
    }

    const consulta = await fetch(urlReserva.toString(), { headers });

    if (!consulta.ok) {
      console.error("Error consultando reserva:", await consulta.text());
      throw new Error("No se pudo consultar la reserva");
    }

    const reservas = await consulta.json();
    const reserva = reservas[0];

    if (!reserva || reserva.estado === "cancelada") {
      return res.status(404).json({
        error: "Reserva no encontrada o no autorizada"
      });
    }

    const saldo = Number(reserva.saldo_pendiente || 0);
    const pagado = Number(reserva.monto_pagado || 0);
    const abono = Number(reserva.monto_abono_requerido || 0);

    // El monto siempre se calcula en el servidor.
    const monto = tipoPago === "saldo"
      ? saldo
      : Math.min(Math.max(0, abono - pagado), saldo);

    if (!reserva.email || !Number.isFinite(monto) || monto <= 0) {
      return res.status(400).json({
        error: tipoPago === "saldo"
          ? "No hay saldo pendiente válido"
          : "No hay un abono pendiente válido"
      });
    }

    const origen = "https://buses-rivas-web-git-pruebas-flow-buses-rivas.vercel.app";

    const commerceOrder = crypto.randomUUID();

    const parametros = {
      apiKey,
      commerceOrder,
      subject: `${tipoPago === "saldo" ? "Saldo restante" : "Abono"} Buses Rivas - Reserva ${reservaId}`,
      email: reserva.email,
      amount: monto,
     urlConfirmation: `${origen}/api/flow-confirmacion?x-vercel-protection-bypass=${encodeURIComponent(process.env.VERCEL_AUTOMATION_BYPASS_SECRET)}`,
      urlReturn: "https://buses-rivas-web-git-pruebas-flow-buses-rivas.vercel.app/?pago=retorno"
    };

    const textoFirma = Object.keys(parametros)
      .sort()
      .map(clave => `${clave}${parametros[clave]}`)
      .join("");

    const firma = crypto
      .createHmac("sha256", secretKey)
      .update(textoFirma)
      .digest("hex");

    const body = new URLSearchParams({
      ...Object.fromEntries(
        Object.entries(parametros).map(
          ([clave, valor]) => [clave, String(valor)]
        )
      ),
      s: firma
    });

    // Registrar la orden pendiente.
    const registro = await fetch(
      `${supabaseUrl}/rest/v1/flow_pagos`,
      {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          reserva_id: reservaId,
          commerce_order: commerceOrder,
          monto,
          estado: "pendiente"
        })
      }
    );

    if (!registro.ok) {
      const detalle = await registro.text();
      console.error("Error registrando pago:", registro.status, detalle);

      if (registro.status === 409) {
        return res.status(409).json({
          error: "Esta reserva ya tiene un pago en proceso."
        });
      }

      throw new Error("No se pudo registrar la orden de pago");
    }

    let respuestaFlow;
    let datosFlow;

    try {
      respuestaFlow = await fetch(
        "https://sandbox.flow.cl/api/payment/create",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded"
          },
          body
        }
      );

      datosFlow = await respuestaFlow.json();

    } catch (error) {
      console.error("Error de conexión con Flow:", error.message);

      return res.status(502).json({
        error: "No se pudo confirmar la respuesta de Flow. Revisa el estado antes de intentar otro pago."
      });
    }

    if (
      !respuestaFlow.ok ||
      !datosFlow.url ||
      !datosFlow.token ||
      (typeof datosFlow.flowOrder !== "string" &&
       typeof datosFlow.flowOrder !== "number") ||
      !String(datosFlow.flowOrder).trim()
    ) {
      const marcarError = await fetch(
        `${supabaseUrl}/rest/v1/flow_pagos?commerce_order=eq.${encodeURIComponent(commerceOrder)}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ estado: "error" })
        }
      );

      if (!marcarError.ok) {
        throw new Error("No se pudo actualizar el estado de la orden");
      }

      return res.status(502).json({
        error: "Flow no pudo crear el pago.",
        codigoHTTP: respuestaFlow.status
      });
    }

    const actualizar = await fetch(
      `${supabaseUrl}/rest/v1/flow_pagos?commerce_order=eq.${encodeURIComponent(commerceOrder)}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          flow_order: String(datosFlow.flowOrder)
        })
      }
    );

    if (!actualizar.ok) {
      throw new Error("No se pudo actualizar la orden de pago");
    }

    return res.status(200).json({
      checkoutUrl: `${datosFlow.url}?token=${datosFlow.token}`
    });

  } catch (error) {
    console.error("Error creando pago Flow:", error.message);

    return res.status(500).json({
      error: "No se pudo crear el pago"
    });
  }
};
