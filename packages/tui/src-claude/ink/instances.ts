// Stodex renders the mirrored Claude UI through @anthropic/ink, so Claude
// utilities must use that renderer's instance registry as they do upstream.
export { instances as default } from '@anthropic/ink'
