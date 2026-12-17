import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authorAvatar, githubAvatarUrl, githubRepository } from './avatars.ts'

test('only public GitHub accounts generate image requests; other identities stay local', () => {
  const avatar = authorAvatar('Example Person', 'private@example.com')
  assert.deepEqual(Object.keys(avatar), ['seed'])
  assert.deepEqual(avatar, authorAvatar('Other Name', 'PRIVATE@example.com'))
  assert.notEqual(avatar.seed, authorAvatar('Example Person', 'another@example.com').seed)
  assert.equal(authorAvatar('Octocat', '583231+octocat@users.noreply.github.com').github, 'id:583231')
  assert.equal(authorAvatar('Octocat', 'Octocat@users.noreply.github.com').github, 'login:octocat')
  assert.equal(authorAvatar('Octocat', 'octocat@users.noreply.github.com.example.com').github, undefined)
  assert.equal(githubAvatarUrl('id:583231')?.href, 'https://avatars.githubusercontent.com/u/583231?s=40')
  assert.equal(githubAvatarUrl('login:octocat')?.href, 'https://github.com/octocat.png?size=40')
  assert.equal(githubAvatarUrl('login:../outside'), null)
  assert.equal(githubAvatarUrl('id:4?redirect=true'), null)
  assert.equal(githubRepository('https://user:secret@github.com/owner/repo.git'), 'owner/repo')
  assert.equal(githubRepository('git@github.com:owner/repo.git'), 'owner/repo')
  assert.equal(githubRepository('https://github.com.example.com/owner/repo.git'), null)
})
