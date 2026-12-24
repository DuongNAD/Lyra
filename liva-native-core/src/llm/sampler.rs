use llama_cpp_2::model::LlamaModel;
use llama_cpp_2::sampling::LlamaSampler;
use llama_cpp_2::token::{LlamaToken, logit_bias::LlamaLogitBias};

/// Chuỗi sampler: grammar GBNF (gốc `root`) rồi greedy.
pub fn create_grammar_sampler(model: &LlamaModel, grammar: &str) -> Result<LlamaSampler, String> {
    let g = LlamaSampler::grammar(model, grammar, "root").map_err(|e| format!("{e:?}"))?;
    Ok(LlamaSampler::chain_simple([g, LlamaSampler::greedy()]))
}

pub fn create_sampler(temperature: f32, top_p: f32) -> LlamaSampler {
    LlamaSampler::chain_simple(standard_steps(temperature, top_p))
}

/// Như [`create_sampler`] nhưng không bao giờ chọn `banned`.
pub fn create_sampler_without(
    model: &LlamaModel,
    banned: LlamaToken,
    temperature: f32,
    top_p: f32,
) -> LlamaSampler {
    let ban = LlamaSampler::logit_bias(
        model.n_vocab(),
        &[LlamaLogitBias::new(banned, f32::NEG_INFINITY)],
    );
    LlamaSampler::chain_simple(std::iter::once(ban).chain(standard_steps(temperature, top_p)))
}

fn standard_steps(temperature: f32, top_p: f32) -> [LlamaSampler; 5] {
    // Standard sampler parameters
    let top_k = 40;
    let min_p = 0.05;
    let seed = rand::random::<u32>();

    [
        LlamaSampler::top_k(top_k),
        LlamaSampler::top_p(top_p, 1),
        LlamaSampler::min_p(min_p, 1),
        LlamaSampler::temp(temperature),
        LlamaSampler::dist(seed),
    ]
}

#[allow(dead_code)]
pub fn create_greedy_sampler() -> LlamaSampler {
    LlamaSampler::greedy()
}

#[cfg(test)]
mod tests {
    use super::*;
    use llama_cpp_2::llama_backend::LlamaBackend;
    use llama_cpp_2::token::{LlamaToken, data::LlamaTokenData, data_array::LlamaTokenDataArray};

    fn ensure_llama_backend() {
        // `LlamaSampler::chain_simple` uses `no_perf = false`, which calls
        // `ggml_time_us()` and requires `LlamaBackend::init()` to initialize
        // the Windows performance counter frequency before sampling.
        let _ = LlamaBackend::init();
    }

    #[test]
    fn greedy_sampler_selects_highest_logit_token() {
        ensure_llama_backend();
        let mut sampler = create_greedy_sampler();
        let mut candidates = LlamaTokenDataArray::new(
            vec![
                LlamaTokenData::new(LlamaToken(1), 0.25, 0.0),
                LlamaTokenData::new(LlamaToken(42), 7.5, 0.0),
                LlamaTokenData::new(LlamaToken(9), -1.0, 0.0),
            ],
            false,
        );

        sampler.apply(&mut candidates);
        let picked = candidates.selected_token();
        assert_eq!(picked, Some(LlamaToken(42)));

        sampler.accept(LlamaToken(42));
        sampler.reset();
    }

    #[test]
    fn standard_sampler_chain_selects_valid_candidate_and_respects_zero_temp() {
        ensure_llama_backend();
        let zero_temp = create_sampler(0.0, 0.9);
        let mut candidates = LlamaTokenDataArray::new(
            vec![
                LlamaTokenData::new(LlamaToken(10), 1.0, 0.0),
                LlamaTokenData::new(LlamaToken(20), 12.0, 0.0),
                LlamaTokenData::new(LlamaToken(30), -4.0, 0.0),
            ],
            false,
        );
        zero_temp.apply(&mut candidates);
        assert_eq!(
            candidates.selected_token(),
            Some(LlamaToken(20)),
            "temperature=0.0 must select argmax candidate"
        );

        let mut stochastic = create_sampler(0.7, 0.95);
        let valid_ids = [LlamaToken(100), LlamaToken(101), LlamaToken(102)];
        let mut stochastic_candidates = LlamaTokenDataArray::new(
            vec![
                LlamaTokenData::new(valid_ids[0], 2.0, 0.0),
                LlamaTokenData::new(valid_ids[1], 2.1, 0.0),
                LlamaTokenData::new(valid_ids[2], 1.9, 0.0),
            ],
            false,
        );
        stochastic.apply(&mut stochastic_candidates);
        let picked = stochastic_candidates
            .selected_token()
            .expect("sampler chain must select a candidate token");
        assert!(
            valid_ids.contains(&picked),
            "selected token {picked:?} must belong to input candidates"
        );
        stochastic.accept(picked);
        stochastic.reset();
    }
}
