import { Link, Meta } from "@solidjs/meta"

export const Favicon = () => {
  return (
    <>
      <Link rel="icon" type="image/png" href="/favicon-96x96-v3.png?v=stodex" sizes="96x96" />
      <Link rel="icon" type="image/svg+xml" href="/favicon-v3.svg?v=stodex" />
      <Link rel="shortcut icon" href="/favicon-v3.ico?v=stodex" />
      <Link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon-v3.png?v=stodex" />
      <Link rel="manifest" href="/site.webmanifest?v=stodex" />
      <Meta name="apple-mobile-web-app-title" content="Stodex" />
    </>
  )
}
