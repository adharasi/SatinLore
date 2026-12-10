/** Fixed transactional copy, shared by the reader's SES sender and the production mail service. */
export function readerCodeMessage(code, purpose) {
  if (typeof code !== "string" || !/^[0-9]{6}$/u.test(code) || !["verify", "reset"].includes(purpose)) {
    throw new Error("Invalid account email");
  }
  const reset = purpose === "reset";
  const subject = reset ? "Your SatinLore password reset code" : "Your SatinLore verification code";
  const title = reset ? "Reset your password" : "Verify your email";
  const instruction = reset
    ? "Enter this code on the SatinLore page where you requested a new password."
    : "Enter this code on the SatinLore page where you started signing up.";
  const preheader = "Your code expires in 10 minutes.";
  const expiry = "This code expires 10 minutes after you request it. If it expires, you can request a new one on the same page.";
  const footer = reset ? "If you didn’t request a reset, you can ignore this email. Your password stays the same."
    : "If you didn’t start signing up, you can ignore this email.";
  const text = [`SatinLore — ${title}`, instruction, code, expiry, footer].join("\n\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light">
<title>${title}</title></head>
<body bgcolor="#151217" style="margin:0;padding:0;background-color:#151217;color:#f6edeb;">
<div aria-hidden="true" style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;max-height:0;max-width:0;overflow:hidden;mso-hide:all;">${preheader}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#151217" style="width:100%;background-color:#151217;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#211b23" style="max-width:496px;width:100%;background-color:#211b23;border:1px solid #4d3c48;border-radius:14px;">
<tr><td style="padding:24px 24px 18px;border-bottom:1px solid #4d3c48;">
<p style="margin:0;font:normal 24px/30px Georgia,'Times New Roman',serif;color:#f6edeb;">Satin<span style="color:#efbccd;font-style:italic;">Lore</span></p></td></tr>
<tr><td style="padding:26px 24px 24px;font-family:Arial,Helvetica,sans-serif;color:#f6edeb;">
<h1 style="margin:0 0 12px;font:normal 34px/40px Georgia,'Times New Roman',serif;color:#f6edeb;">${title}</h1>
<p style="margin:0;font:normal 16px/24px Arial,Helvetica,sans-serif;color:#e2d7dc;">${instruction}</p>
<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:20px 0;width:100%;">
<tr><td bgcolor="#30232c" align="center" style="padding:16px 0;background-color:#30232c;border:1px solid #916b7f;border-radius:8px;">
<span dir="ltr" style="white-space:nowrap;font:bold 32px/40px 'Courier New',Courier,monospace;letter-spacing:4px;color:#f8d6e1;">${code}</span>
</td></tr></table>
<p style="margin:0;font:normal 14px/21px Arial,Helvetica,sans-serif;color:#d5c7ce;">${expiry}</p></td></tr>
<tr><td style="padding:17px 24px 20px;border-top:1px solid #4d3c48;">
<p style="margin:0;font:normal 13px/20px Arial,Helvetica,sans-serif;color:#c9b9c2;">${footer}</p></td></tr>
</table></td></tr></table></body></html>`;
  return {subject, preheader, text, html};
}
