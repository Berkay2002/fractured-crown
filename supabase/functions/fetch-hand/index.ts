import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const supabaseAuth = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )

    const { data: { user }, error: userError } = await supabaseAuth.auth.getUser()
    if (userError || !user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }
    const userId = user.id

    const { room_id } = await req.json()
    if (!room_id) {
      return new Response(JSON.stringify({ error: 'room_id required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

    // Get player
    const { data: player } = await supabase
      .from('players')
      .select('id')
      .eq('room_id', room_id)
      .eq('user_id', userId)
      .maybeSingle()

    if (!player) {
      return new Response(JSON.stringify({ error: 'Not a player in this room' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Get game state
    const { data: gs } = await supabase
      .from('game_state')
      .select('current_phase, current_herald_id, current_lord_commander_id')
      .eq('room_id', room_id)
      .single()

    if (!gs || gs.current_phase !== 'legislative') {
      return new Response(JSON.stringify({ error: 'Not in legislative phase', hand: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const isHerald = player.id === gs.current_herald_id
    const isLC = player.id === gs.current_lord_commander_id

    if (!isHerald && !isLC) {
      return new Response(JSON.stringify({ error: 'Not herald or LC', hand: null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Cards in hand: three are the Herald's, two are the Lord Commander's
    const { data: cards } = await supabase.from('policy_deck').select('id, card_type').eq('room_id', room_id).eq('pile', 'discard').lt('position', 0).order('position', { ascending: true })
    const count = cards?.length ?? 0

    let hand: string[] | null = null
    let role: string = ''

    if (isHerald && count === 3) {
      role = 'herald'
    } else if (isLC && count === 2) {
      role = 'lord_commander'
    }
    if (role) hand = cards!.map((c) => c.card_type)

    // Lets a Herald who reloads the page see that the edicts are already passed on
    const passed = isHerald && count === 2

    return new Response(JSON.stringify({ hand, role, passed }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  } catch (err) {
    return new Response(JSON.stringify({ error: 'Internal error', details: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }
})
