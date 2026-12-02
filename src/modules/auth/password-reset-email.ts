import { randomUUID } from 'node:crypto';
import { MOC_MARIA_EMAIL_FROM } from '../../shared/email/moc-maria-email';

export function passwordResetEmail(
  token: string,
  minutes: number,
): { subject: string; text: string; html: string } {
  if (!/^[A-Za-z0-9_-]{54}$/.test(token)) throw new Error('Invalid reset token format');
  const url = 'https://mocmaria.com/dat-lai-mat-khau#token=' + token;
  return {
    subject: 'Mộc Maria - Đặt lại mật khẩu của bạn',
    text: [
      'Mộc Maria đã nhận được yêu cầu đặt lại mật khẩu.',
      'Tạo mật khẩu mới: ' + url,
      'Liên kết có hiệu lực trong ' + minutes + ' phút và chỉ sử dụng một lần.',
      'Nếu bạn không yêu cầu, hãy bỏ qua email này.',
    ].join('\n'),
    html: `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:24px 12px;background:#f3f6f1;font-family:Arial,sans-serif;color:#244331"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center"><table role="presentation" width="100%" style="max-width:520px;background:white;border:1px solid #dce6dd;border-radius:16px;overflow:hidden"><tr><td style="background:#186448;color:white;padding:28px;font-size:24px;font-weight:bold">Mộc Maria<br><span style="font-size:12px;font-weight:normal">WELLNESS LOUNGE</span></td></tr><tr><td style="padding:28px"><h1 style="font-size:24px;color:#186448">Đặt lại mật khẩu</h1><p style="line-height:1.6">Mộc Maria đã nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn. Nhấn vào nút bên dưới để tạo mật khẩu mới.</p><p style="text-align:center;margin:28px 0"><a href="${url}" style="display:inline-block;background:#186448;color:white;padding:15px 26px;border-radius:9px;text-decoration:none;font-weight:bold">Đặt lại mật khẩu</a></p><p style="background:#edf5ef;padding:14px;border-radius:8px">Liên kết có hiệu lực trong ${minutes} phút và chỉ sử dụng một lần.</p><p style="font-size:13px;overflow-wrap:anywhere">Nếu nút không hoạt động, mở liên kết:<br><a href="${url}">${url}</a></p><p style="font-size:13px;color:#617065">Nếu bạn không yêu cầu thay đổi mật khẩu, hãy bỏ qua email này. Không chia sẻ liên kết với bất kỳ ai.</p></td></tr><tr><td align="center" style="padding:20px;background:#edf5ef;font-size:13px">Trân trọng, đội ngũ Mộc Maria<br>mocmaria.com</td></tr></table></td></tr></table></body></html>`,
  };
}

export async function enqueuePasswordReset(
  email: string,
  token: string,
  minutes: number,
): Promise<void> {
  const base = process.env['QUEUE_SERVICE_URL']?.trim();
  const key = process.env['QUEUE_API_KEY']?.trim();
  if (!base || !key) throw new Error('Password reset mail unavailable');
  const id = randomUUID();
  const response = await fetch(base.replace(/\/$/, '') + '/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': key },
    body: JSON.stringify({
      queue: 'email',
      name: 'email.send',
      data: {
        ...passwordResetEmail(token, minutes),
        from: MOC_MARIA_EMAIL_FROM,
        to: email,
        purpose: 'moc-maria-password-reset',
        correlationId: id,
      },
      options: { attempts: 3, jobId: 'password-reset-' + id },
    }),
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (response.status !== 202) throw new Error('Password reset enqueue failed');
}
