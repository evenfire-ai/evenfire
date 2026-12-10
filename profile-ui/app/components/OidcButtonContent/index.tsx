import Image from 'next/image'

function providerLogo(label: string): string | undefined {
  // The public sign-in configuration exposes the display label as its only provider metadata.
  switch (label.trim().toLowerCase()) {
    case 'google':
    case 'google workspace':
      return '/brand/sign-in/google.png'
    case 'microsoft':
    case 'microsoft entra':
    case 'microsoft entra id':
      return '/brand/sign-in/microsoft.svg'
    case 'microsoft teams':
    case 'teams':
      return '/brand/teams.svg'
    case 'okta':
      return '/brand/sign-in/okta.svg'
  }
}

export function OidcButtonContent({ label }: { label: string }) {
  const logo = providerLogo(label)
  if (!logo) return <>Continue with {label}</>
  const isGoogle = logo.endsWith('/google.png')
  return (
    <span className="cu-btn__content">
      <span
        className={`cu-oidc-provider-logo-frame${isGoogle ? ' cu-oidc-provider-logo-frame--google' : ''}`}
      >
        <Image
          className={`cu-oidc-provider-logo${isGoogle ? ' cu-oidc-provider-logo--google' : ''}`}
          src={logo}
          alt=""
          width={isGoogle ? 14 : 18}
          height={isGoogle ? 14 : 18}
        />
      </span>
      <span>Continue with {label}</span>
    </span>
  )
}
