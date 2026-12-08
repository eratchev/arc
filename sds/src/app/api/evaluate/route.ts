import { NextRequest, NextResponse, after } from 'next/server';
import { createEvaluator, EVAL_PROMPT_VERSION } from '@arc/llm';
import type { EvaluatorProvider } from '@arc/llm';
import { createServerClient } from '@/lib/supabase/server';
import { syncSessionToMOS } from '@/lib/connectors/mos-sync';

export async function POST(request: NextRequest) {
  let body: { responseId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const responseId = body?.responseId;
  if (typeof responseId !== 'string' || !responseId) {
    return NextResponse.json({ error: 'responseId required' }, { status: 400 });
  }

  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Fetch the response and its session/prompt
  const { data: response } = await supabase
    .schema('sds')
    .from('responses')
    .select('*, sessions:session_id(*, prompts:prompt_id(*))')
    .eq('id', responseId)
    .single();

  if (!response) {
    return NextResponse.json({ error: 'Response not found' }, { status: 404 });
  }

  const session = response.sessions as Record<string, unknown> | null;
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  const prompt = session.prompts as Record<string, unknown> | null;
  if (!prompt) {
    return NextResponse.json({ error: 'Prompt not found' }, { status: 404 });
  }

  let evaluator: EvaluatorProvider;
  try {
    const provider = process.env.LLM_PROVIDER === 'openai' ? 'openai' : 'claude';
    evaluator = createEvaluator(provider);
  } catch (err) {
    console.error('Failed to create evaluator:', err);
    return NextResponse.json({ error: 'Evaluator not configured' }, { status: 500 });
  }

  let result: Awaited<ReturnType<EvaluatorProvider['evaluate']>>;
  try {
    result = await evaluator.evaluate(
      {
        title: prompt.title as string,
        description: prompt.description as string,
        constraints: prompt.constraints as string[],
        expected_components: prompt.expected_components as string[],
      },
      {
        architecture_text: response.architecture_text,
        mermaid_diagram: response.mermaid_diagram,
        notes: response.notes,
      },
    );
  } catch (err) {
    console.error('LLM evaluation failed:', err);
    return NextResponse.json({ error: 'Evaluation failed' }, { status: 502 });
  }

  // Store evaluation
  const { data: evaluation, error: evalError } = await supabase
    .schema('sds')
    .from('evaluations')
    .insert({
      response_id: responseId,
      llm_provider: evaluator.name,
      llm_model: evaluator.model,
      eval_prompt_version: EVAL_PROMPT_VERSION,
      raw_response: result.raw_response,
      overall_score: result.overall_score,
      component_score: result.component_score,
      scaling_score: result.scaling_score,
      reliability_score: result.reliability_score,
      tradeoff_score: result.tradeoff_score,
      components_found: result.components_found,
      components_missing: result.components_missing,
      scaling_gaps: result.scaling_gaps,
      suggestions: result.suggestions,
    })
    .select('id')
    .single();

  if (evalError || !evaluation) {
    console.error('Failed to store evaluation:', evalError);
    return NextResponse.json({ error: 'Failed to store evaluation' }, { status: 500 });
  }

  // Update session status to evaluated. The evaluation is already stored, so a
  // failure here is logged rather than surfaced to the user.
  const { error: statusError } = await supabase
    .schema('sds')
    .from('sessions')
    .update({ status: 'evaluated' })
    .eq('id', session.id as string);
  if (statusError) {
    console.error('Failed to mark session evaluated:', statusError);
  }

  // Sync to the MOS knowledge graph after the response is sent. `after()` keeps
  // the serverless invocation alive until the sync settles, unlike a detached
  // promise which the platform may freeze or kill.
  after(async () => {
    try {
      await syncSessionToMOS(
        {
          id: session.id as string,
          user_id: session.user_id as string,
          prompt_id: session.prompt_id as string,
          mode: session.mode as string,
          status: 'evaluated',
          started_at: session.started_at as string,
          ended_at: session.ended_at as string | null,
          time_spent_sec: session.time_spent_sec as number | null,
        },
        {
          id: evaluation.id as string,
          overall_score: result.overall_score,
          component_score: result.component_score,
          scaling_score: result.scaling_score,
          reliability_score: result.reliability_score,
          tradeoff_score: result.tradeoff_score,
          components_found: result.components_found,
        },
      );
    } catch (err) {
      console.error('MOS sync failed:', err);
    }
  });

  return NextResponse.json({ success: true });
}
